/**
 * Convierte el catalogo vivo de OpenCode en candidatos del pool.
 *
 * Fuente: `ctx.model.list()` -> { location, data: Model.Info[] }
 *
 * Forma verificada de Model.Info:
 *   { providerID, modelID, variants: [{ id, settings }],
 *     cost: { input, output }, limit: { context },
 *     capabilities: { tools, input: ['text','image'] } }
 *
 * El catalogo CACHEADO (models.json) no sirve para esto: no trae `variants`.
 * Solo el vivo las expone. Por eso se lee del servidor, no del disco.
 */

import type { Candidate, Effort } from './pool.ts'
import { capabilityScore, EFFORT_ORDER, syncCatalog } from './pool.ts'
import { forgetSpeed } from './speed.ts'

type RawModel = {
  providerID?: string
  modelID?: string
  id?: string
  variants?: ReadonlyArray<{ id?: string } | string>
  /**
   * Forma REAL: array de tramos, `[{ input, output, cache }]`, con un tramo
   * extra por cada salto de contexto. NO es un objeto plano.
   *
   * Esto costo un fallo silencioso: `cost.input` sobre un array es `undefined`,
   * asi que ningun modelo pasaba el filtro `free` y el pool quedaba vacio.
   */
  cost?: ReadonlyArray<{ input?: number; output?: number }> | { input?: number; output?: number }
  limit?: { context?: number }
  capabilities?: { tools?: boolean; input?: ReadonlyArray<string> }
  /** Estado en el catalogo: active | beta | deprecated. Solo se descarta deprecated. */
  status?: string
  /** El usuario o el catalogo pueden deshabilitar un modelo. */
  enabled?: boolean
}

/** El endpoint envuelve la coleccion; se aceptan ambas formas. */
function unwrap(response: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(response)) return response
  const wrapper = response as { data?: unknown } | undefined
  if (wrapper && Array.isArray(wrapper.data)) return wrapper.data
  return []
}

function variantIds(model: RawModel): string[] {
  const ids: string[] = []
  if (!Array.isArray(model.variants)) return ids
  for (const variant of model.variants) {
    if (typeof variant === 'string' && variant) ids.push(variant)
    else if (variant && typeof variant === 'object' && variant.id !== undefined) ids.push(String(variant.id))
  }
  return ids
}

/**
 * Un modelo es gratis solo si TODOS sus tramos son 0. Mirar solo el primer
 * tramo clasificaria como free un modelo con tramos de pago.
 */
function isFreeCost(model: RawModel): boolean {
  const bands = Array.isArray(model.cost) ? model.cost : model.cost ? [model.cost] : []
  if (bands.length === 0) return false
  return bands.every((band) => band?.input === 0 && band?.output === 0)
}

/** El maximo nivel de razonamiento que el modelo acepta de verdad. */
function maxEffortOf(ids: readonly string[]): Effort | undefined {
  let best: Effort | undefined
  for (const id of ids) {
    const level = id as Effort
    if (!EFFORT_ORDER.includes(level)) continue
    if (level === 'none') continue
    if (best === undefined || EFFORT_ORDER.indexOf(level) > EFFORT_ORDER.indexOf(best)) {
      best = level
    }
  }
  return best
}

/** Variante maxima: nivel de esfuerzo, `thinking` o ninguna (default). */
function topVariantOf(ids: readonly string[]): { variant?: string; effort?: Effort } {
  const effort = maxEffortOf(ids)
  if (effort) return { variant: effort, effort }
  if (ids.some((id) => id.toLowerCase() === 'thinking')) return { variant: 'thinking' }
  return {}
}

/** Cache por proceso: el catalogo cambia poco y leerlo es una llamada HTTP. */
let cached: { at: number; models: ReadonlyArray<Candidate> } | undefined

/**
 * Vida del cache del catalogo.
 *
 * 15 minutos. El catalogo de OpenCode se refresca cada 5, pero leerlo mas a
 * menudo no aporta nada: los modelos no aparecen ni desaparecen en segundos, y
 * cada lectura es una llamada HTTP desde el hook.
 *
 * Contrapartida: un modelo free recien anadido puede tardar hasta 15 minutos en
 * ser elegible. Si se necesita antes, `invalidateCandidates()` fuerza la
 * relectura en el siguiente turno.
 */
const CACHE_MS = 15 * 60_000

/**
 * Ultimo catalogo sincronizado con el estado de salud.
 *
 * Cuando la lista de modelos cambia, se olvida la cuarentena de los que
 * desaparecieron y se olvidan las mediciones de velocidad de los que son
 * nuevos. Sin esto, un modelo free recien anadido podria heredar un estado
 * rancio y no elegirse nunca.
 */
function syncWithPool(models: ReadonlyArray<Candidate>): void {
  const { added, removed } = syncCatalog(
    models.map((m) => ({ providerID: m.providerID, modelID: m.modelID })),
  )

  for (const id of added) {
    const slash = id.indexOf('/')
    if (slash > 0) forgetSpeed(id.slice(0, slash), id.slice(slash + 1))
  }

  if (added.length > 0 || removed.length > 0) {
    console.log(
      `[effort-router] catalogo cambio: +${added.length} modelos, -${removed.length}` +
        (added.length > 0 ? ` (nuevos: ${added.slice(0, 5).join(', ')}${added.length > 5 ? '…' : ''})` : ''),
    )
  }
}

export async function loadCandidates(
  list: () => Promise<unknown>,
  { force = false }: { force?: boolean } = {},
): Promise<ReadonlyArray<Candidate>> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached.models

  const raw = unwrap(await list())
  const models: Candidate[] = []

  for (const entry of raw) {
    const model = entry as RawModel
    const providerID = model.providerID
    const modelID = model.modelID ?? model.id
    if (!providerID || !modelID) continue

    // Solo modelos ofrecibles: descartar deshabilitados o `deprecated`.
    // `beta` SI vale: subq-savant-1.4-free es beta y lo usa la primaria.
    if (model.enabled === false) continue
    if (model.status === 'deprecated') continue

    // `cost` es un array de tramos; se exige que todos sean gratis.
    const free = isFreeCost(model)
    if (!free) continue

    const variants = variantIds(model)
    const top = topVariantOf(variants)
    const maxEffort = top.effort
    const context = model.limit?.context ?? 0
    const tools = model.capabilities?.tools === true
    const vision = (model.capabilities?.input ?? []).includes('image')
    const scoringEffort = maxEffort ?? (top.variant === 'thinking' ? ('high' as Effort) : undefined)

    models.push({
      providerID,
      modelID,
      free,
      context,
      tools,
      vision,
      variants,
      maxEffort,
      maxVariant: top.variant ?? 'default',
      capability: capabilityScore({ context, vision, maxEffort: scoringEffort }),
    })
  }

  cached = { at: Date.now(), models }
  syncWithPool(models)
  return models
}

export function invalidateCandidates(): void {
  cached = undefined
  cachedAll = undefined
}

/**
 * ¿Este modelo es gratis?
 *
 * Se consulta el catalogo completo (incluye los de pago) y se mira `cost[0]`.
 * Sirve para la regla R19: si el modelo de la primaria es free, va al maximo.
 *
 * Si el catalogo no responde o el modelo no aparece, devuelve `false`: se
 * prefiere no aplicar la regla antes que aplicarla por error a un modelo caro.
 */
export async function isFreeModel(
  list: () => Promise<unknown>,
  providerID: string,
  modelID: string,
): Promise<boolean> {
  try {
    const all = await loadAllModels(list)
    const found = all.find((c) => c.providerID === providerID && c.modelID === modelID)
    return found?.free === true
  } catch {
    return false
  }
}

/** Cache separada para "todos los modelos", incluidos los de pago. */
let cachedAll: { at: number; models: ReadonlyArray<Candidate> } | undefined

/**
 * Todos los modelos como candidatos, sin filtrar por precio.
 *
 * Sirve para comparar al padre contra los free: el padre suele ser de pago,
 * asi que no aparece en `loadCandidates`.
 */
export async function loadAllModels(
  list: () => Promise<unknown>,
  { force = false }: { force?: boolean } = {},
): Promise<ReadonlyArray<Candidate>> {
  if (!force && cachedAll && Date.now() - cachedAll.at < CACHE_MS) return cachedAll.models

  const raw = unwrap(await list())
  const models: Candidate[] = []

  for (const entry of raw) {
    const model = entry as RawModel
    const providerID = model.providerID
    const modelID = model.modelID ?? model.id
    if (!providerID || !modelID) continue

    // Mismos filtros de estado que `loadCandidates`: no ofrecer deshabilitados
    // ni deprecated como padre/modelo pedido.
    if (model.enabled === false) continue
    if (model.status === 'deprecated') continue

    const free = isFreeCost(model)
    const variants = variantIds(model)
    const top = topVariantOf(variants)
    const maxEffort = top.effort
    const context = model.limit?.context ?? 0
    const vision = (model.capabilities?.input ?? []).includes('image')
    const scoringEffort = maxEffort ?? (top.variant === 'thinking' ? ('high' as Effort) : undefined)

    models.push({
      providerID,
      modelID,
      free,
      context,
      tools: model.capabilities?.tools === true,
      vision,
      variants,
      maxEffort,
      maxVariant: top.variant ?? 'default',
      capability: capabilityScore({ context, vision, maxEffort: scoringEffort }),
    })
  }

  cachedAll = { at: Date.now(), models }
  return models
}
