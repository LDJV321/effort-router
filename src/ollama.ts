/**
 * Arranque y reinicio de Ollama.
 *
 * Por que existe: Ollama no esta instalado como servicio de Windows, asi que
 * no arranca solo. Cuando se cierra (o el runner muere por falta de VRAM), el
 * clasificador local falla con `network:local-unavailable` hasta que alguien
 * lo levanta a mano.
 *
 * Reglas de seguridad:
 *  - No se reinicia a si mismo en bucle: enfriamiento entre intentos.
 *  - No mata procesos ajenos: solo el `ollama serve` que se detecta por
 *    linea de comandos.
 *  - Si el arranque no da resultado, deja de intentarlo y lo registra.
 *  - Nunca lanza: un fallo aqui no debe romper una peticion.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Arranca Ollama sin bloquear la carga del plugin.
 *
 * `import('node:child_process')` es estatico arriba, pero el spawn real se
 * aisla aqui para que un fallo del sandbox (el plugin corre dentro del
 * servidor) no impida que el modulo se evalue.
 */
function startServe(exe: string): boolean {
  try {
    const child = spawn(exe, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

export type OllamaStatus = 'up' | 'down' | 'starting'

/** Rutas fijas conocidas del ejecutable (sin resolver por PATH). */
function candidates(): string[] {
  const local = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local')
  return [
    join(local, 'Programs', 'Ollama', 'ollama.exe'),
    join(local, 'Ollama', 'ollama.exe'),
    '/usr/local/bin/ollama',
    '/opt/homebrew/bin/ollama',
    '/usr/bin/ollama',
  ]
}

function executable(): string | undefined {
  const override = process.env.EFFORT_ROUTER_OLLAMA_EXE?.trim()
  if (override) {
    const resolved = resolve(override)
    return existsSync(resolved) ? resolved : undefined
  }
  for (const candidate of candidates()) {
    if (existsSync(candidate)) return resolve(candidate)
  }
  return undefined
}

/** Raiz de la API: `http://127.0.0.1:11434`. */
function root(url: string): string {
  return url.replace(/\/api\/(generate|chat|ps|tags)$/, '')
}

export async function isUp(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const response = await fetch(`${root(url)}/api/version`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
    try {
      await response.body?.cancel?.()
    } catch {
      // Best-effort.
    }
    return response.ok
  } catch {
    return false
  }
}

/** Espera a que la API responda, sondeando. */
async function waitUp(url: string, maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (await isUp(url, 1500)) return true
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

type SupervisorState = {
  attempts: number
  lastAttempt: number
  lastStartup: Promise<boolean> | undefined
}

const state: SupervisorState = { attempts: 0, lastAttempt: 0, lastStartup: undefined }

/** Enfriamiento entre arranques: no se martillea el sistema. */
const COOLDOWN_MS = 60_000
/** Maximo de intentos seguidos antes de rendirse. */
const MAX_ATTEMPTS = 3
/** Margen para que el servidor abra el puerto. */
const START_TIMEOUT_MS = 20_000

export type RecoveryResult =
  | { readonly ok: true; readonly action: 'none' | 'started' }
  | { readonly ok: false; readonly reason: 'cooldown' | 'gave-up' | 'no-executable' | 'start-failed' | 'already-starting' }

/**
 * Garantiza que Ollama esta arriba.
 *
 * - Si ya responde: no hace nada.
 * - Si esta caido: lo arranca y espera.
 * - Si falla varias veces: se rinde y lo reporta, sin bucle infinito.
 */
/**
 * Serializa los intentos de recuperacion. Sin esto dos llamadas concurrentes
 * pueden pasar a la vez la comprobacion `isUp` y lanzar dos `ollama serve`.
 */
let recoveryQueue: Promise<unknown> = Promise.resolve()

export function ensureOllama(url: string): Promise<RecoveryResult> {
  const next = recoveryQueue.then(() => recover(url))
  recoveryQueue = next.catch(() => undefined)
  return next
}

async function recover(url: string): Promise<RecoveryResult> {
  // Ya hay un arranque en curso: se comparte en vez de lanzar otro.
  if (state.lastStartup) {
    const ok = await state.lastStartup
    return ok ? { ok: true, action: 'none' } : { ok: false, reason: 'already-starting' }
  }

  if (await isUp(url)) {
    state.attempts = 0
    return { ok: true, action: 'none' }
  }

  if (state.attempts >= MAX_ATTEMPTS) {
    return { ok: false, reason: 'gave-up' }
  }

  if (Date.now() - state.lastAttempt < COOLDOWN_MS) {
    return { ok: false, reason: 'cooldown' }
  }

  const exe = executable()
  if (!exe) return { ok: false, reason: 'no-executable' }

  state.lastAttempt = Date.now()
  state.attempts += 1

  const startup = (async () => {
    // `detached` + `stdio: ignore`: el servidor sobrevive al plugin y no
    // escribe en nuestra salida. `windowsHide` evita una consola emergente.
    if (!startServe(exe)) return false
    return await waitUp(url, START_TIMEOUT_MS)
  })()

  state.lastStartup = startup
  try {
    const ok = await startup
    if (ok) state.attempts = 0
    return ok ? { ok: true, action: 'started' } : { ok: false, reason: 'start-failed' }
  } finally {
    state.lastStartup = undefined
  }
}

/** Estado para el comando de diagnostico. */
export function supervisorState(): { attempts: number; sinceLastMs: number } {
  return {
    attempts: state.attempts,
    sinceLastMs: state.lastAttempt === 0 ? 0 : Date.now() - state.lastAttempt,
  }
}
