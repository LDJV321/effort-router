/**
 * Clasificadores del esfuerzo de razonamiento.
 *
 * Cadena: clasificador remoto -> local. La primera que responda manda.
 * Ninguno lanza: devuelven undefined y el llamador decide.
 *
 * Protocolo del clasificador remoto:
 *
 *   POST {url}
 *   { state: { history, request },
 *     questions: { category: { type: 'choice', instructions, criteria } },
 *     model }
 *
 *   -> { answers: { category: { choice: 'hard', confidence: 0.82 } } }
 *
 * `criteria` es un mapa id -> descripcion. El clasificador elige una.
 */

import type { Effort, RouterConfig } from './config.ts'
import { HISTORY_LIMITS } from './config.ts'
import { readJsonLimited } from './http.ts'
import { askLocal } from './local.ts'
import { ensureOllama } from './ollama.ts'

export type ClassifyInput = {
  readonly agent: string
  readonly kind: string
  readonly request: string
  readonly history: ReadonlyArray<{ role: string; text: string }>
}

export type Classification = {
  readonly effort: Effort
  readonly why: string
  readonly source: 'jev' | 'local'
  readonly ms: number
  /** Categoria devuelta por el clasificador, si la hubo. */
  readonly category?: string
  readonly confidence?: number
}

/** Las mismas cuatro categorias de OpenChamber, para reutilizar su criterio. */
const CATEGORIES: Record<string, string> = {
  trivial:
    'Trivial, mechanical, or purely factual work: rename a symbol, fix a typo, reformat, add a comment, answer a short factual question about a known file, run one obvious command and report the output. Not for anything requiring design judgement or multi-file reasoning.',
  research:
    'Read and explain existing code or behaviour without changing it: explain how a module works, find where something is implemented, summarise what a change does. Not for requests that ask for edits or a plan.',
  implement:
    'Ordinary engineering with a clear, bounded shape: implement a well-specified function, endpoint, or component; write or fix tests for existing behaviour; a localised bug fix where the cause is already understood. Not for open-ended architecture, subtle concurrency, or unknown-cause debugging.',
  hard: 'Hard reasoning, ambiguity, planning, or high blast radius: debug a failure whose cause is unknown, plan or design a change across several modules, security, auth, concurrency, data-migration, or money-handling logic. Not for work a competent mid-level engineer would finish without thinking hard.',
}

/**
 * Instrucciones literales de OpenChamber. Se reutilizan porque cubren el caso
 * que mas rompe un router tonto: "dale" autoriza el trabajo descrito antes.
 */
const ROUTING_INSTRUCTIONS = [
  'Pick the task category that best describes this coding request, judging the reasoning it demands rather than the length of the reply it asks for.',
  'A request that wants a one-line answer to a hard debugging or design question is still hard; a long but mechanical edit is still trivial.',
  'The thing to classify is `request`, the latest user message. Read `history` (earlier conversation, oldest first) only to understand what `request` refers to, then judge the reasoning `request` itself demands. Do not let the difficulty of work already done in `history` raise or lower the category.',
  'A bare approval such as "go", "yes", "approve", or "do it" authorises the work just described in history: classify it as the category that work demands, not as trivial.',
].join('\n')

/** Categoria -> esfuerzo. `implement` se queda en medium; `hard` sube a high. */
export const CATEGORY_EFFORT: Record<string, Effort> = {
  trivial: 'low',
  research: 'low',
  implement: 'medium',
  hard: 'high',
}

/** Motivo por el que un clasificador no respondio. */
export type BackendFailure = 'timeout' | 'http-error' | 'network' | 'unparseable' | 'no-url'

/** Lo que devuelve un intento: exito o el motivo del fallo. Nunca lanza. */
export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: BackendFailure; readonly detail?: string }

async function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
): Promise<Attempt<{ json: unknown; ms: number }>> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    })
    if (!response.ok) {
      return { ok: false, reason: 'http-error', detail: `HTTP ${response.status}` }
    }
    try {
      const json = await readJsonLimited(response)
      return { ok: true, value: { json, ms: Date.now() - started } }
    } catch (error) {
      const aborted = (error as { name?: string } | undefined)?.name === 'AbortError'
      return {
        ok: false,
        reason: aborted ? 'timeout' : 'unparseable',
        detail: String(error).slice(0, 120),
      }
    }
  } catch (error) {
    const aborted = (error as { name?: string } | undefined)?.name === 'AbortError'
    return {
      ok: false,
      reason: aborted ? 'timeout' : 'network',
      detail: aborted ? `${timeoutMs}ms` : String(error).slice(0, 120),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function askJev(
  config: RouterConfig,
  input: ClassifyInput,
): Promise<Attempt<Classification>> {
  if (!config.jev.url) return { ok: false, reason: 'no-url' }

  const body = {
    model: config.jev.model,
    state: {
      // Mas contexto que antes: el mismo mensaje ambiguo ("y eso?") clasifica
      // `trivial` sin historial y `hard` con el. Ver HISTORY_LIMITS en index.ts.
      request: input.request.slice(0, HISTORY_LIMITS.requestChars),
      history: input.history
        .slice(-HISTORY_LIMITS.turns)
        .map((turn) => ({ role: turn.role, text: turn.text.slice(0, HISTORY_LIMITS.charsPerTurn) })),
    },
    questions: {
      category: {
        type: 'choice',
        instructions: ROUTING_INSTRUCTIONS,
        criteria: CATEGORIES,
      },
    },
  }

  const result = await postJson(config.jev.url, body, config.jev.timeoutMs)
  if (!result.ok) return result

  const answers = (result.value.json as { answers?: Record<string, unknown> })?.answers
  const answer = answers?.category as
    | { choice?: string; confidence?: number }
    | string
    | undefined

  let category: string | undefined
  let confidence: number | undefined

  if (typeof answer === 'string') category = answer
  else if (answer && typeof answer === 'object') {
    category = typeof answer.choice === 'string' ? answer.choice : undefined
    confidence = typeof answer.confidence === 'number' ? answer.confidence : undefined
  }

  if (category && CATEGORY_EFFORT[category]) {
    return {
      ok: true,
      value: {
        effort: CATEGORY_EFFORT[category]!,
        why: `category=${category}${confidence !== undefined ? ` conf=${confidence.toFixed(2)}` : ''}`,
        source: 'jev',
        ms: result.value.ms,
        category,
        confidence,
      },
    }
  }

  return { ok: false, reason: 'unparseable', detail: JSON.stringify(answers ?? null).slice(0, 120) }
}

/**
 * Respaldo con clasificador local.
 *
 * Devuelve la ruta; se traduce a esfuerzo con la misma tabla que el remoto.
 * ambos backends sean intercambiables.
 */
export async function askLocalRoute(
  config: RouterConfig,
  input: ClassifyInput,
): Promise<Attempt<Classification>> {
  const result = await askLocal(
    {
      url: config.local.url,
      model: config.local.model,
      timeoutMs: config.local.timeoutMs,
      keepAlive: config.local.keepAlive,
    },
    { request: input.request, history: input.history },
  )

  if (!result.ok) {
    return { ok: false, reason: result.reason, detail: result.detail ?? 'local-unavailable' }
  }

  const effort = CATEGORY_EFFORT[result.route]

  // `other` es una respuesta VALIDA del clasificador, no un fallo.
  //
  // El clasificador local lo devuelve para lo que no encaja en ninguna ruta: un saludo
  // ("hola, como estas?"), un agradecimiento, una pregunta fuera de alcance.
  // Antes se trataba como `unparseable`, sumaba al breaker de `local`, y a los
  // 3 saludos el clasificador local quedaba excluido 5 minutos.
  //
  // Medido: el modelo devuelve JSON correcto en el 100% de los casos; el fallo
  // era del plugin al rechazar `other`.
  //
  // Se resuelve como `low`: no hay nada que clasificar, asi que no hace falta
  // razonamiento. Es lo mismo que ya hace la tabla para `trivial`/`research`.
  if (!effort && result.route === 'other') {
    return {
      ok: true,
      value: {
        effort: 'low',
        why: 'local route=other',
        source: 'local',
        ms: result.ms,
        category: 'other',
      },
    }
  }

  if (!effort) {
    return { ok: false, reason: 'unparseable', detail: `route=${result.route}` }
  }

  return {
    ok: true,
    value: {
      effort,
      why: `local route=${result.route}`,
      source: 'local',
      ms: result.ms,
      category: result.route,
    },
  }
}

/** Un intento fallido, para que el llamador pueda registrarlo. */
export type FailedAttempt = { source: string; reason: BackendFailure; detail?: string }

export type ClassifyResult = {
  readonly classification?: Classification
  /** Intentos que fallaron antes del que respondio (o todos, si ninguno). */
  readonly failures: ReadonlyArray<FailedAttempt>
  /** Clasificadores saltados por el circuit breaker, sin llegar a llamarlos. */
  readonly skipped: ReadonlyArray<string>
}

/**
 * Circuit breaker por clasificador.
 *
 * Sin esto, un clasificador con cuota agotada cuesta 4 segundos de timeout en CADA
 * request y luego se le vuelve a preguntar, una y otra vez. Medido: 4 fallos
 * 429 seguidos, 16 segundos tirados.
 *
 * Estados:
 *  - cerrado   : se consulta normalmente
 *  - abierto   : se salta durante COOLDOWN_MS
 *  - semi      : tras el cooldown se deja pasar UNA prueba
 */
type Breaker = {
  failures: number
  openedAt: number
  probing: boolean
}

const THRESHOLD = 3
const COOLDOWN_MS = 5 * 60_000

const breakers = new Map<string, Breaker>()

function breakerFor(id: string): Breaker {
  let breaker = breakers.get(id)
  if (!breaker) {
    breaker = { failures: 0, openedAt: 0, probing: false }
    breakers.set(id, breaker)
  }
  return breaker
}

/** true si el clasificador puede consultarse ahora. */
export function allowed(id: string): boolean {
  const breaker = breakerFor(id)
  if (breaker.failures < THRESHOLD) return true

  const elapsed = Date.now() - breaker.openedAt
  if (elapsed < COOLDOWN_MS) return false

  // Cooldown cumplido: se permite una unica prueba.
  if (breaker.probing) return false
  breaker.probing = true
  return true
}

export function recordSuccess(id: string): void {
  const breaker = breakerFor(id)
  breaker.failures = 0
  breaker.openedAt = 0
  breaker.probing = false
}

export function recordFailure(id: string): void {
  const breaker = breakerFor(id)
  breaker.failures += 1
  breaker.probing = false
  if (breaker.failures >= THRESHOLD) breaker.openedAt = Date.now()
}

/** Estado para el comando de diagnostico. */
export function breakerState(): Array<{ id: string; failures: number; open: boolean; retryInMs: number }> {
  const now = Date.now()
  const out: Array<{ id: string; failures: number; open: boolean; retryInMs: number }> = []
  for (const [id, breaker] of breakers) {
    const open = breaker.failures >= THRESHOLD && now - breaker.openedAt < COOLDOWN_MS
    out.push({
      id,
      failures: breaker.failures,
      open,
      retryInMs: open ? Math.max(0, COOLDOWN_MS - (now - breaker.openedAt)) : 0,
    })
  }
  return out
}

export function resetBreakers(): void {
  breakers.clear()
}

/**
 * Recorre la cadena y devuelve el primer acierto, junto con los fallos previos.
 *
 * Los fallos se devuelven en vez de descartarse: sin ellos, un clasificador
 * caido se ve en el log igual que uno que nunca se consulto.
 */
export async function classify(
  config: RouterConfig,
  input: ClassifyInput,
): Promise<ClassifyResult> {
  const failures: FailedAttempt[] = []
  const skipped: string[] = []

  for (const source of config.chain) {
    if (!allowed(source)) {
      skipped.push(source)
      continue
    }

    if (source === 'jev') {
      const result = await askJev(config, input)
      if (result.ok) {
        recordSuccess('jev')
        return { classification: result.value, failures, skipped }
      }
      recordFailure('jev')
      failures.push({ source: 'jev', reason: result.reason, detail: result.detail })
    }
    if (source === 'local') {
      // El clasificador local no esta arriba: se intenta recuperar antes de rendirse.
      // clasificador falla siempre. Se levanta antes de rendirse.
      const recovered = await ensureOllama(config.local.url)
      if (!recovered.ok) {
        recordFailure('local')
        failures.push({ source: 'local', reason: 'network', detail: `ollama:${recovered.reason}` })
        continue
      }

      // Refresco bajo demanda retirado: hacia una peticion a /api/ps en cada
      // clasificacion y el modelo ya se mantiene con keep_alive de 24h.
      const result = await askLocalRoute(config, input)
      if (result.ok) {
        recordSuccess('local')
        return { classification: result.value, failures, skipped }
      }
      recordFailure('local')
      failures.push({ source: 'local', reason: result.reason, detail: result.detail })
    }
  }

  return { failures, skipped }
}
