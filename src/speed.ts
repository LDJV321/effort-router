/**
 * Rapidez observada por modelo.
 *
 * Es el criterio MAS DEBIL del router, y es opcional por diseño. Sirve para
 * desempatar cuando la capacidad no decide y el usuario tiene prisa; nunca para
 * elegir un modelo peor por ser mas rapido.
 *
 * Regla (definida con el usuario): "que no sea un criterio fuerte, pero si el
 * usuario tiene prisa usarlo; si no, dejarlo como ultimo criterio poco
 * importante".
 *
 * Por eso `speedBias` tiene tres niveles y el de por defecto es 'off':
 *
 *   off    -> la rapidez se ignora por completo. Comportamiento original.
 *   soft   -> desempata: un penalti de 0-2 puntos sobre una capacidad de 85-110.
 *             Solo cambia el resultado si dos modelos estan casi empatados.
 *   strong -> pesa mas (0-8 puntos), para cuando el usuario tiene prisa.
 *
 * Nunca puede superar a la capacidad ni al contexto: en 'strong', un modelo
 * con 20 puntos mas de capacidad gana aunque el otro sea mucho mas rapido.
 *
 * Los datos viven en `speed.json` dentro del directorio de estado. Se alimentan
 * de mediciones reales; un modelo sin medicion es neutro (penalti 0), asi que
 * la ausencia de datos no penaliza a nadie.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFile } from './atomic.ts'
import { stateDir } from './state.ts'

export type SpeedBias = 'off' | 'soft' | 'strong'

/** Muestras por modelo: media incremental con tope para no arrastrar un pico. */
type Entry = {
  /** Media incremental de duracion en ms. */
  ms: number
  /** Cuantas mediciones sostienen esa media (tope MAX_SAMPLES). */
  n: number
}

type Store = { version: 1; models: Record<string, Entry> }

const MAX_SAMPLES = 200

function file(): string {
  return join(stateDir(), 'speed.json')
}

let cache: Store | undefined

function readEntries(input: unknown): Record<string, Entry> {
  const out: Record<string, Entry> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [model, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as { ms?: unknown; n?: unknown }
    const ms = Number(entry.ms)
    const n = Number(entry.n)
    if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(n) || n <= 0) continue
    out[model] = { ms, n: Math.min(Math.round(n), MAX_SAMPLES) }
  }
  return out
}

function load(): Store {
  if (cache) return cache
  try {
    if (existsSync(file())) {
      const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Store>
      if (raw && typeof raw === 'object' && raw.models && typeof raw.models === 'object') {
        cache = { version: 1, models: readEntries(raw.models) }
        return cache
      }
    }
  } catch {
    // Un fichero corrupto no debe romper el router: se empieza de cero.
  }
  cache = { version: 1, models: {} }
  return cache
}

function save(store: Store): void {
  try {
    atomicWriteFile(file(), JSON.stringify(store, null, 2))
    cache = store
  } catch (error) {
    console.log(`[effort-router] speed save failed: ${String(error)}`)
    cache = store
  }
}

function key(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`
}

/**
 * Registra una duracion observada.
 *
 * Se guarda una media incremental (EMA con n creciente): un pico aislado pesa
 * poco cuando ya hay muestras y la estimacion no se dispara.
 */
export function recordSpeed(
  providerID: string,
  modelID: string,
  ms: number,
): void {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 30 * 60_000) return

  const store = load()
  const id = key(providerID, modelID)
  const previous = store.models[id]

  // Media incremental con tope de muestras: barata y estable.
  const n = Math.min((previous?.n ?? 0) + 1, MAX_SAMPLES)
  const next = previous ? previous.ms + (ms - previous.ms) / n : ms

  store.models[id] = { ms: Math.round(next), n }
  save(store)
}

/** Duracion estimada en ms, o undefined si nunca se midio. */
export function speedOf(providerID: string, modelID: string): number | undefined {
  const entry = load().models[key(providerID, modelID)]
  return entry && entry.n > 0 ? entry.ms : undefined
}

/** Todas las mediciones, para el comando de diagnostico. */
export function speedReport(): Array<{ model: string; ms: number; n: number }> {
  return Object.entries(load().models)
    .map(([model, entry]) => ({ model, ms: entry.ms, n: entry.n }))
    .sort((a, b) => a.ms - b.ms)
}

export function resetSpeed(): void {
  save({ version: 1, models: {} })
}

/**
 * Olvida la medicion de un modelo.
 *
 * Se llama cuando un modelo entra nuevo al catalogo: si reaparece con otra
 * version o en otro endpoint, su tiempo anterior no dice nada. Sin esto, un
 * modelo recien anadido puede salir penalizado por una medicion que no es suya.
 */
export function forgetSpeed(providerID: string, modelID: string): void {
  const store = load()
  const id = key(providerID, modelID)
  if (!(id in store.models)) return
  delete store.models[id]
  save(store)
}

/**
 * Penalti de rapidez, en las mismas unidades que `capabilityScore`.
 *
 * `capability` va de ~85 (barato) a ~108 (capaz). El penalti se calcula con
 * log10 de los segundos para que un modelo 10x mas lento no gane 10x de castigo:
 *
 *   1 s   -> log10(1)   = 0
 *   10 s  -> log10(10)  = 1
 *   100 s -> log10(100) = 2
 *
 * Con 'soft' se multiplica por 2 (0-4 puntos: desempate).
 * Con 'strong' se multiplica por 4 (0-8 puntos: pesa, pero nunca domina).
 *
 * Tope duro de 8 puntos a proposito: la escala de capacidad va de ~85 a ~108
 * (23 puntos entre el mas barato y el mas capaz del pool). Con 8 como maximo,
 * la rapidez puede decidir entre modelos de capacidad parecida, pero no puede
 * hacer que un modelo 20 puntos peor gane por ser rapido.
 */
export function speedPenalty(
  bias: SpeedBias,
  providerID: string,
  modelID: string,
): number {
  if (bias === 'off') return 0

  const ms = speedOf(providerID, modelID)
  if (ms === undefined) return 0

  const seconds = Math.max(0.001, ms / 1000)
  const magnitude = Math.max(0, Math.log10(seconds))
  const factor = bias === 'strong' ? 4 : 2
  return Math.min(MAX_PENALTY, magnitude * factor)
}

/**
 * Tope del penalti.
 *
 * Se queda muy por debajo de la diferencia entre el modelo mas barato y el mas
 * capaz (23 puntos), para que la rapidez nunca pueda invertir una decision de
 * capacidad.
 */
const MAX_PENALTY = 8
