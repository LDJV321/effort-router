/**
 * Pool de rotacion de modelos free.
 *
 * Regla de negocio (definida con el usuario):
 *  - Solo modelos free. El router no elige modelos de pago.
 *  - Si un free falla, se rota al siguiente. Nunca se cae a pago.
 *  - Si TODOS los free estan caidos, el router se rinde y el agente usa el
 *    modelo del padre, que ya estaba decidido.
 *  - Razonamiento: siempre el maximo que acepte el modelo elegido.
 *
 * Tres estados de fallo, cada uno con su salida:
 *  - agotado   (429 / free-limit) -> excluido hasta resetAt o 1 h
 *  - roto      (2 fallos en 10 min) -> breaker 10 min
 *  - trabado   (timeout) -> breaker 5 min
 */

export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const EFFORT_ORDER: readonly Effort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** Un modelo candidato, tal como lo devuelve el catalogo vivo. */
export type Candidate = {
  readonly providerID: string
  readonly modelID: string
  readonly free: boolean
  readonly context: number
  readonly tools: boolean
  readonly vision: boolean
  readonly variants: readonly string[]
  /** Ultimo nivel de razonamiento disponible (maximo relativo del modelo). */
  readonly maxEffort: Effort | undefined
  /**
   * Variante maxima a aplicar: nivel de esfuerzo, `thinking` o `default`.
   * Opcional para compatibilidad con fixtures de pruebas antiguos.
   */
  readonly maxVariant?: string
  /** Peso de capacidad, para ordenar. Mas alto = mas capaz. */
  readonly capability: number
}

export type FailureKind = 'exhausted' | 'eol' | 'broken' | 'stuck'

type Health = {
  failures: number
  lastFailure: number
  exhaustedUntil: number
  kind: FailureKind | undefined
}

const health = new Map<string, Health>()

/** Ventanas de cada estado. */
const BROKEN_WINDOW_MS = 10 * 60_000
const BROKEN_COOLDOWN_MS = 10 * 60_000
const STUCK_COOLDOWN_MS = 5 * 60_000
const EXHAUSTED_DEFAULT_MS = 60 * 60_000
// Un modelo con end-of-life (410) no vuelve solo en 10 minutos: la fuente
// puede tardar dias en marcarlo `deprecated`. Se excluye 24 h; si el catalogo
// lo quita o lo marca `deprecated`, `syncCatalog` lo olvida antes.
const EOL_COOLDOWN_MS = 24 * 60 * 60_000
const BROKEN_THRESHOLD = 2

function key(candidate: { providerID: string; modelID: string }): string {
  return `${candidate.providerID}/${candidate.modelID}`
}

function healthOf(id: string): Health {
  let entry = health.get(id)
  if (!entry) {
    entry = { failures: 0, lastFailure: 0, exhaustedUntil: 0, kind: undefined }
    health.set(id, entry)
  }
  return entry
}

/** ¿Se puede usar este modelo ahora? */
export function usable(candidate: { providerID: string; modelID: string }, now = Date.now()): boolean {
  const entry = healthOf(key(candidate))
  if (entry.exhaustedUntil > now) return false

  if (entry.kind === 'broken' && now - entry.lastFailure < BROKEN_COOLDOWN_MS) return false
  if (entry.kind === 'stuck' && now - entry.lastFailure < STUCK_COOLDOWN_MS) return false

  return true
}

export function recordExhausted(
  candidate: { providerID: string; modelID: string },
  resetAt?: number,
): void {
  const entry = healthOf(key(candidate))
  entry.kind = 'exhausted'
  entry.exhaustedUntil = resetAt ?? Date.now() + EXHAUSTED_DEFAULT_MS
  entry.lastFailure = Date.now()
}

export function recordBroken(candidate: { providerID: string; modelID: string }): void {
  const entry = healthOf(key(candidate))
  const now = Date.now()
  // Fallos dentro de la ventana se acumulan; fuera, se reinicia la cuenta y
  // se limpia un `broken` ya vencido.
  if (now - entry.lastFailure > BROKEN_WINDOW_MS) {
    entry.failures = 0
    if (entry.kind === 'broken') entry.kind = undefined
  }
  entry.failures += 1
  entry.lastFailure = now
  if (entry.failures >= BROKEN_THRESHOLD) entry.kind = 'broken'
}

export function recordStuck(candidate: { providerID: string; modelID: string }): void {
  const entry = healthOf(key(candidate))
  entry.kind = 'stuck'
  entry.lastFailure = Date.now()
}

/**
 * Registra un modelo retirado por el proveedor (HTTP 410 / end of life).
 *
 * No es un fallo transitorio: el modelo ya no existe en el proveedor. Se
 * excluye con una ventana larga. `recordSuccess` no limpia este estado: el
 * exito de un spawn no demuestra que el modelo responda.
 */
export function recordEol(candidate: { providerID: string; modelID: string }): void {
  const entry = healthOf(key(candidate))
  const now = Date.now()
  entry.kind = 'eol'
  entry.lastFailure = now
  entry.exhaustedUntil = Math.max(entry.exhaustedUntil, now + EOL_COOLDOWN_MS)
}

export function recordSuccess(candidate: { providerID: string; modelID: string }): void {
  const entry = health.get(key(candidate))
  if (entry?.kind === 'eol' && entry.exhaustedUntil > Date.now()) return
  health.delete(key(candidate))
}

/**
 * Olvida el estado de salud de un modelo.
 *
 * Se usa cuando el catalogo cambia: si un modelo reaparece (o se arregla en el
 * proveedor), no debe heredar la cuarentena de una caida anterior. Un modelo
 * nuevo tiene que poder elegirse desde el primer turno.
 */
export function forgetHealth(candidate: { providerID: string; modelID: string }): void {
  health.delete(key(candidate))
}

/**
 * Sincroniza el estado de salud con el catalogo actual.
 *
 * Hace dos cosas:
 *
 *  1. Olvida la salud de modelos que YA NO estan en el catalogo. Si un modelo se
 *     retira y vuelve, empieza limpio.
 *  2. Devuelve los modelos que son nuevos respecto a la ultima sincronizacion,
 *     para que el llamador pueda limpiar tambien sus mediciones de velocidad.
 *
 * El objetivo es que anadir un modelo free se note de inmediato: sin cuarentena
 * heredada y sin tiempos viejos que lo penalicen.
 */
export function syncCatalog(
  present: ReadonlyArray<{ providerID: string; modelID: string }>,
): { added: string[]; removed: string[] } {
  const live = new Set(present.map((c) => key(c)))

  const removed: string[] = []
  for (const id of [...health.keys()]) {
    if (!live.has(id)) {
      health.delete(id)
      removed.push(id)
    }
  }

  // Un modelo es "nuevo" si no estaba en el ultimo catalogo visto. No se mira
  // `health`: un modelo sano nunca aparece ahi y siempre seria "nuevo".
  const added: string[] = []
  for (const id of live) {
    if (!knownModels.has(id)) added.push(id)
  }

  knownModels = live
  return { added, removed }
}

/** Ultimo catalogo visto, para detectar altas y bajas. */
let knownModels = new Set<string>()

/** Estado en texto, para el diario y el comando de diagnostico. */
export function healthReport(): Array<{
  model: string
  kind: string
  failures: number
  retryInMs: number
}> {
  const now = Date.now()
  const out: Array<{ model: string; kind: string; failures: number; retryInMs: number }> = []
  for (const [id, entry] of health) {
    let retryInMs = 0
    if (entry.exhaustedUntil > now) retryInMs = entry.exhaustedUntil - now
    else if (entry.kind === 'broken') retryInMs = Math.max(0, BROKEN_COOLDOWN_MS - (now - entry.lastFailure))
    else if (entry.kind === 'stuck') retryInMs = Math.max(0, STUCK_COOLDOWN_MS - (now - entry.lastFailure))

    out.push({ model: id, kind: entry.kind ?? 'ok', failures: entry.failures, retryInMs })
  }
  return out
}

export function resetHealth(): void {
  health.clear()
  knownModels = new Set<string>()
}

/**
 * Peso de capacidad, para ordenar el pool.
 *
 * No hay metrica objetiva en el catalogo, asi que se compone:
 * contexto (escala log), soporte de vision, y profundidad de razonamiento.
 * El precio no entra: todos son free y el usuario lo descarto como criterio.
 */
export function capabilityScore(input: {
  context: number
  vision: boolean
  maxEffort: Effort | undefined
}): number {
  const ctx = Math.log2(Math.max(1, input.context / 1000)) // ~8 para 256K, ~10 para 1M
  const effort = input.maxEffort ? EFFORT_ORDER.indexOf(input.maxEffort) : 0
  return ctx * 10 + effort + (input.vision ? 2 : 0)
}

/**
 * Elige el mejor candidato usable.
 *
 * Orden: capacidad descendente. Los no usables se descartan, no se penalizan:
 * un modelo agotado no debe aparecer al final, debe desaparecer hasta que
 * vuelva a estar disponible.
 */
export function pick(
  candidates: ReadonlyArray<Candidate>,
  options: { requireVision?: boolean; minContext?: number } = {},
): Candidate | undefined {
  const valid = candidates.filter((candidate) => {
    if (!candidate.free) return false
    if (!candidate.tools) return false
    if (!candidate.maxEffort) return false
    if (options.requireVision && !candidate.vision) return false
    if (options.minContext !== undefined && candidate.context < options.minContext) return false
    return usable(candidate)
  })

  if (valid.length === 0) return undefined

  return valid.reduce((best, current) =>
    current.capability > best.capability ? current : best,
  )
}
