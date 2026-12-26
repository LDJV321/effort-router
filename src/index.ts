/**
 * effort-router — enrutado contextual del esfuerzo de razonamiento.
 *
 * Fase 1: solo el esfuerzo. No toca modelo ni proveedor.
 *
 * Punto de control: `session.context`, que corre inmediatamente antes de cada
 * request y expone `model` y `options` como mutables.
 *
 * Cadena de decision: clasificador remoto/local -> perfil estatico del agente.
 * El resultado SIEMPRE se acota contra las variantes reales del modelo:
 * pedir una que no existe lanza VariantUnavailableError y rompe la sesion.
 *
 * Compatibilidad: Node ejecuta esto quitando tipos (no compilando). Sin
 * parameter properties, sin enums, imports relativos con extension .ts.
 */

import { createHash } from 'node:crypto'

import { Plugin } from '@opencode/plugin'

import { resolveVariants, type ModelVariants } from './catalog.ts'
import { classify, type ClassifyResult } from './classifier.ts'
import {
  DEFAULT_CONFIG,
  EFFORT_ORDER,
  HISTORY_LIMITS,
  baseFor,
  clamp,
  clampFloorToModel,
  clampToModel,
  isEffortVariant,
  rank,
  topReasoningVariantOfModel,
  type Effort,
  type RouterConfig,
} from './config.ts'
import { Journal, type JournalEntry } from './journal.ts'
import { ensureWarm } from './local.ts'
import { recentFor, buildReport } from './diagnose.ts'
import { loadCandidates, loadAllModels, invalidateCandidates, isFreeModel } from './candidates.ts'
import type { Candidate } from './pool.ts'
import { usable } from './pool.ts'
import { classifyAgent, decideSubagent, isBounded, isSubagentTool, needsVision, recordOutcome } from './subagent.ts'
import type { TaskCategory, TaskSize } from './subagent.ts'
import { heuristicSize, resolveCategory } from './taskkind.ts'
import { bump, decay, floorFor, forgetSession, isCorrection, isRepeat, key as learnKey, lastPromptFor, rememberPrompt, rememberVariant, save as saveLearn } from './learn.ts'

function turnKeyFor(sessionID: string, agent: string, request: string): string {
  return `${sessionID}|${agent}|${createHash('sha1').update(request).digest('hex')}`
}

/** Rasgos del modelo elegido, para el diario. */
function chosenTraits(
  model: string,
  candidates: ReadonlyArray<Candidate>,
  parentCandidate: Candidate | undefined,
): {
  tools?: boolean
  vision?: boolean
  contextTokens?: number
  capability?: { chosen: number; parent: number }
} {
  const slash = model.indexOf('/')
  const providerID = slash > 0 ? model.slice(0, slash) : model
  const modelID = slash > 0 ? model.slice(slash + 1) : ''
  const found = candidates.find((c) => c.providerID === providerID && c.modelID === modelID)
  if (!found) return {}
  return {
    tools: found.tools,
    vision: found.vision,
    contextTokens: found.context,
    ...(parentCandidate
      ? { capability: { chosen: found.capability, parent: parentCandidate.capability } }
      : {}),
  }
}

/** Cache por turno: `context` corre por llamada, no por envio. */
type TurnState = {
  effort: Effort
  classifiedAt: number
}

const turnCache = new Map<string, TurnState>()
const variantCache: Map<string, ModelVariants> = new Map()

/**
 * Guarda de precalentamiento a nivel de modulo.
 *
 * `setup()` corre una vez por instancia de Location. Sin esta bandera, cada
 * instancia lanzaba su propia peticion al clasificador local.
 */
let warmStarted = false

/**
 * Clasificaciones en curso, por clave de turno.
 *
 * `turnCache` solo se rellena cuando la clasificacion TERMINA. Sin este mapa,
 * dos peticiones del mismo turno que llegan a la vez clasifican las dos.
 */
const inFlight = new Map<string, Promise<ClassifyResult>>()

/**
 * Nivel de razonamiento fijado por el router para un modelo decidido en
 * `tool.execute.before`.
 *
 * El padre muta `input.model` antes de que el hijo exista, pero el `context`
 * del hijo corre despues. Este mapa conecta ambos momentos: si el modelo de
 * la request esta aqui, se usa su nivel en vez de clasificar.
 */
type RouterMark = { at: number; effort?: string }
const routerModels = new Map<string, RouterMark>()
const ROUTER_MODEL_TTL_MS = 60 * 60_000

/**
 * Pico de razonamiento alcanzado por sesion+agente+kind.
 *
 * Existe para que el clasificador no pueda DEGRADAR un trabajo ya empezado:
 * si un turno se clasifico como dificil y se aplico `high`, el siguiente no
 * puede caer a `low` porque el clasificador local cambie de opinion.
 *
 * Caso real: un subagente de `implement` arranco en `high`; 10 segundos despues
 * el clasificador local etiqueto lo mismo como `research` y lo dejo en `low`
 * durante 13 turnos.
 */
const sessionFloors = new Map<string, Effort>()

/** Contexto minimo para reemplazar un modelo en un reintento de la primaria. */
const MIN_CONTEXT_RETRY = 200_000

/**
 * Intentos por sesion antes de rotar el modelo de la primaria.
 *
 * Se reinicia cuando se rota: el modelo nuevo vuelve a tener su margen.
 */
const retryAttempts = new Map<string, number>()

/**
 * Modelos que ya fallaron en esta sesion durante el mismo incidente.
 *
 * Se excluyen de los reemplazos durante 60 minutos aunque su cooldown global
 * (`usable`) ya haya expirado. Sin esto, cuando el timeout de 5 min coincide
 * con el `stuck` de 5 min, el retry puede rotar en circulo entre los mismos
 * tres modelos distintos en un ciclo.
 */
const RETRY_FAILED_TTL_MS = 60 * 60_000
const retryFailed = new Map<string, Map<string, number>>()

function isRecentlyFailed(sessionID: string, model: string, now = Date.now()): boolean {
  const perSession = retryFailed.get(sessionID)
  if (!perSession) return false
  const at = perSession.get(model)
  if (at === undefined) return false
  if (now - at >= RETRY_FAILED_TTL_MS) {
    perSession.delete(model)
    if (perSession.size === 0) retryFailed.delete(sessionID)
    return false
  }
  return true
}

function markRecentlyFailed(sessionID: string, model: string, now = Date.now()): void {
  let perSession = retryFailed.get(sessionID)
  if (!perSession) {
    perSession = new Map()
    retryFailed.set(sessionID, perSession)
  }
  perSession.set(model, now)
}

/** Diferencia de capacidad aceptable para preferir otro proveedor. */
const PROVIDER_DIVERSITY_TOLERANCE = 2.5

/**
 * El modelo que traia cada sesion ANTES de que el router la tocara.
 *
 * Es la ultima red: si el pool se queda sin nada usable, se vuelve a este en
 * vez de escalar a un modelo de pago. Se guarda al entrar en la sesion.
 */
const sessionParents = new Map<
  string,
  { ref: { providerID: string; id: string }; label: string; parentID?: string }
>()

/**
 * Errores que significan "el modelo NUNCA llego a correr".
 *
 * OpenCode tipa el error (`to-session-error.ts`), asi que se puede distinguir
 * un fallo de proveedor de un fallo durante la generacion:
 *
 *   provider.rate-limit   -> 429, cuota. No corrio.
 *   provider.free-limit   -> cuota gratuita agotada. No corrio.
 *   provider.quota        -> cuota del plan. No corrio.
 *   provider.auth         -> credenciales. No corrio.
 *   provider.transport    -> red / DNS. No corrio.
 *   provider.unreachable  -> no se pudo conectar. No corrio.
 *   provider.invalid-request -> el proveedor rechazo la peticion. No corrio.
 *
 * Los demas (`provider.internal`, `provider.invalid-output`, `timeout`,
 * `tool.*`) implican que el modelo si empezo a trabajar.
 */
const NO_START_TYPES = [
  'provider.rate-limit',
  'provider.free-limit',
  // OpenCode 2.4.x reporta la cuota free agotada como
  // `provider.go-active` (workspace con Go activo pero cuota free agotada).
  // Si no esta aqui, `didNotStart` devuelve false, el retry cree tener margen
  // (attempt 2/3) y no rota; OpenCode no reintenta ese error y la sesion muere.
  'provider.go-active',
  'provider.go-limit',
  'provider.quota',
  'provider.budget-limit',
  'provider.chatgpt-limit',
  'provider.chatgpt-workspace-limit',
  'provider.auth',
  'provider.transport',
  'provider.unreachable',
  'provider.invalid-request',
]

/** Texto de respaldo cuando el error llega sin tipo (versiones antiguas). */
function safeString(value: unknown): string {
  try {
    return JSON.stringify(value ?? '')
  } catch {
    return String(value ?? '')
  }
}

const NO_START_TEXT =
  /429|rate.?limit|free.?limit|usage.?limit|limit reached|quota|insufficient|unauthorized|forbidden|api.?key|enotfound|econnrefused|getaddrinfo|socket hang up/i

/**
 * ¿El modelo nunca llego a correr?
 *
 * Mira primero el tipo del error, que es lo fiable. Si no hay tipo, cae al
 * texto. Ante la duda devuelve `false`: se prefiere dar margen a rotar antes
 * de tiempo y perder un modelo que solo tuvo un tropiezo.
 */
function didNotStart(error: unknown): boolean {
  const type = (error as { type?: unknown } | undefined)?.type
  if (typeof type === 'string') {
    const normalized = type.toLowerCase()
    if (NO_START_TYPES.some((t) => normalized === t || normalized.startsWith(`${t}.`))) return true
    // Un tipo conocido que no esta en la lista = si corrio.
    if (normalized.startsWith('provider.') || normalized.startsWith('tool.')) return false
  }

  const text = safeString(error).toLowerCase()
  return NO_START_TEXT.test(text)
}

/** Descripcion corta del error para el diario. */
function describeError(error: unknown): string {
  const type = (error as { type?: unknown } | undefined)?.type
  if (typeof type === 'string' && type) return type

  const message = (error as { message?: unknown } | undefined)?.message
  if (typeof message === 'string' && message) return message.slice(0, 80)

  const text = safeString(error)
  return text.slice(0, 80)
}

/** Mensaje legible del error (el `type` solo se pierde el "end of life"). */
function describeErrorDetail(error: unknown): string | undefined {
  const message = (error as { message?: unknown } | undefined)?.message
  if (typeof message === 'string' && message) return message.slice(0, 220)
  const text = safeString(error)
  return text && text !== '""' ? text.slice(0, 220) : undefined
}

/**
 * Delegaciones recientes por sesion, para atribuir una correccion al hijo.
 *
 * Cuando el usuario corrige, el error casi siempre lo cometio un subagente, no
 * el padre. Pero el hook `prompt` solo existe en la sesion del usuario: la del
 * hijo no recibe prompts suyos. Esta lista es el puente.
 */
type Delegation = { agent: string; kind: string; model: string; at: number }
const delegations = new Map<string, Delegation[]>()

/** Ventana en la que una correccion se considera referida a esa delegacion. */
const DELEGATION_WINDOW_MS = 30 * 60_000

function rememberDelegation(sessionID: string, entry: Delegation): void {
  const list = delegations.get(sessionID) ?? []
  list.push(entry)
  const cutoff = Date.now() - DELEGATION_WINDOW_MS
  delegations.set(
    sessionID,
    list.filter((item) => item.at >= cutoff),
  )
}

/** Subagentes que trabajaron en esta sesion dentro de la ventana reciente. */
function delegatedInLastTurn(sessionID: string): Delegation[] {
  const cutoff = Date.now() - DELEGATION_WINDOW_MS
  const list = (delegations.get(sessionID) ?? []).filter((item) => item.at >= cutoff)
  // Uno por agente: si se delego tres veces al mismo, cuenta una correccion.
  const seen = new Set<string>()
  const out: Delegation[] = []
  for (const item of [...list].reverse()) {
    const id = `${item.agent}#${item.kind}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push(item)
  }
  return out
}

/**
 * Cuanto vive una marca de delegacion.
 *
 * Un hijo arranca pocos segundos despues de la delegacion. Si la sesion no
 * llega a usar el modelo en esta ventana, la marca sobra y debe caducar: si
 * no, el modelo quedaria fijado en el nivel del router indefinidamente.
 */
const PIN_TTL_MS = 5 * 60_000

function parentOwner(parentID: string | undefined): string | undefined {
  return parentID && parentID !== 'router-delegated' ? parentID : undefined
}

function routerKey(sessionID: string, label: string): string {
  return `${sessionID}|${label}`
}

function pruneRouterModels(now = Date.now()): void {
  for (const [key, mark] of routerModels) {
    if (now - mark.at >= ROUTER_MODEL_TTL_MS) routerModels.delete(key)
  }
  if (routerModels.size > 2000) {
    const excess = routerModels.size - 1000
    let i = 0
    for (const key of routerModels.keys()) {
      if (i++ >= excess) break
      routerModels.delete(key)
    }
  }
}

function markRouterModel(sessionID: string, label: string, effort?: string, now = Date.now()): void {
  pruneRouterModels(now)
  routerModels.set(routerKey(sessionID, label), {
    at: now,
    ...(effort !== undefined ? { effort } : {}),
  })
}

function routerMark(
  sessionID: string,
  parentID: string | undefined,
  label: string,
  now = Date.now(),
): RouterMark | undefined {
  const owners = [sessionID, parentOwner(parentID)].filter((x): x is string => Boolean(x))
  for (const owner of owners) {
    const key = routerKey(owner, label)
    const mark = routerModels.get(key)
    if (!mark) continue
    if (now - mark.at >= ROUTER_MODEL_TTL_MS) {
      routerModels.delete(key)
      continue
    }
    return mark
  }
  return undefined
}

function isRouterChosen(
  sessionID: string,
  parentID: string | undefined,
  label: string,
  now = Date.now(),
): boolean {
  return routerMark(sessionID, parentID, label, now) !== undefined
}

function pendingFor(
  sessionID: string,
  parentID: string | undefined,
  label: string,
  now = Date.now(),
): { effort: string; at: number } | undefined {
  const mark = routerMark(sessionID, parentID, label, now)
  if (!mark?.effort || mark.effort === 'default' || now - mark.at >= PIN_TTL_MS) return undefined
  return { effort: mark.effort, at: mark.at }
}

/**
 * Elige la variante a aplicar: la maxima del modelo o, si el router fijo un
 * nivel compatible, ese nivel. Devuelve `default` si no hay override posible.
 */
function variantForPin(
  pin: string | undefined,
  top: { variant: string; effort: Effort | undefined },
  variants: readonly string[],
): string {
  if (!pin || pin === 'default') return top.variant
  if (pin === 'thinking') return variants.some((v) => v.toLowerCase() === 'thinking') ? 'thinking' : top.variant
  if (isEffortVariant(pin)) {
    const compatible = clampToModel(pin, variants)
    return compatible ?? top.variant
  }
  return top.variant
}

function pruneState(now = Date.now()): void {
  pruneRouterModels(now)
  for (const [sid, perSession] of retryFailed) {
    for (const [model, at] of perSession) {
      if (now - at >= RETRY_FAILED_TTL_MS) perSession.delete(model)
    }
    if (perSession.size === 0) retryFailed.delete(sid)
  }
  for (const map of [sessionParents, sessionFloors, delegations] as Map<string, unknown>[]) {
    if (map.size <= 2000) continue
    const excess = map.size - 1000
    let i = 0
    for (const key of map.keys()) {
      if (i++ >= excess) break
      map.delete(key)
    }
  }
  if (delegatedSessionIDs.size > 2000) {
    const excess = delegatedSessionIDs.size - 1000
    let i = 0
    for (const id of delegatedSessionIDs) {
      if (i++ >= excess) break
      delegatedSessionIDs.delete(id)
    }
  }
}

/**
 * ¿La sesion es hija de otra?
 *
 * Los subagentes llevan `parentID`. Si se puede leer, se sabe con certeza; si
 * `session.get` no lo expone (segun version), se cae a la marca que deja el
 * router al delegar (`delegations`) y, por ultimo, a `pendingEffort`.
 *
 * Todo es best-effort: si no se puede saber, se trata como primaria, que es el
 * comportamiento conservador.
 */
/**
 * Padre declarado dentro de `session.metadata`.
 *
 * Los agentes de un workflow de OpenChamber no llevan `parentID` de primer
 * nivel: la relacion viaja en
 * `metadata.openchamber = { kind: 'workflow-agent', parentID: 'ses_...' }`.
 * Sin leerla se clasifican como sesiones primarias y R18 (hijo siempre al
 * maximo) no se aplica.
 */
function parentFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined
  const record = metadata as Record<string, unknown>
  const openchamber = record.openchamber
  if (openchamber && typeof openchamber === 'object') {
    const nested = openchamber as Record<string, unknown>
    const parent = nested.parentID ?? nested.parentId
    if (typeof parent === 'string' && parent.length > 0) return parent
  }
  const direct = record.parentID ?? record.parentId
  if (typeof direct === 'string' && direct.length > 0) return direct
  return undefined
}

async function resolveParentID(
  event: unknown,
  ctx: {
    session?: {
      get?: (input: { sessionID: string }) => Promise<unknown>
    }
  },
): Promise<string | undefined> {
  const ev = event as { sessionID?: string; parentID?: string } | undefined
  const sessionID = ev?.sessionID

  // Algunas versiones lo traen en el propio evento.
  if (typeof ev?.parentID === 'string' && ev.parentID.length > 0) return ev.parentID
  if (!sessionID) return undefined

  try {
    const raw = await ctx.session?.get?.({ sessionID })
    const wrapped = raw as {
      data?: { parentID?: unknown; parentId?: unknown; metadata?: unknown }
    } | undefined
    const direct = raw as { parentID?: unknown; parentId?: unknown; metadata?: unknown } | undefined
    const info = wrapped?.data ?? direct
    const directParent = info?.parentID ?? info?.parentId
    let parent: unknown = directParent
    const metaParent = directParent === undefined ? parentFromMetadata(info?.metadata) : undefined
    if (typeof metaParent === 'string' && metaParent.length > 0) {
      // La metadata puede ser escrita por terceros: solo se acepta si apunta a
      // una sesion que existe segun el servidor.
      try {
        const candidate = await ctx.session?.get?.({ sessionID: metaParent })
        if (candidate) parent = metaParent
      } catch {
        // Padre inexistente o inaccesible: se ignora la metadata.
      }
    }
    if (typeof parent === 'string' && parent.length > 0) {
      // Se aprovecha para recordar que esta sesion es hija: si luego
      // `session.get` no responde, la marca local sigue valiendo.
      delegatedSessionIDs.add(sessionID)
      return parent
    }
    // `parentID: null` explicito significa primaria: se devuelve undefined.
    if (info && 'parentID' in info) {
      delegatedSessionIDs.delete(sessionID)
      return undefined
    }
  } catch {
    // Sin acceso a la sesion: se decide por las marcas locales.
  }

  // Marcas locales: el router sabe a que sesiones delego.
  if (delegatedSessionIDs.has(sessionID)) return 'router-delegated'
  return undefined
}

/** Sesiones que este router sabe que son hijas, por haber delegado a ellas. */
const delegatedSessionIDs = new Set<string>()

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (part && typeof part === 'object') {
      const candidate = part as { type?: string; text?: string }
      if (candidate.type === 'text' && typeof candidate.text === 'string') {
        parts.push(candidate.text)
      }
    }
  }
  return parts.join('\n')
}

function lastUserMessage(messages: ReadonlyArray<unknown>): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; content?: unknown }
    if (message?.role !== 'user') continue
    return extractText(message.content)
  }
  return ''
}

/**
 * Ultimos turnos de la conversacion, para dar contexto al clasificador.
 *
 * Los limites viven en `config.ts` (HISTORY_LIMITS) para que `classifier.ts`
 * los use sin dependencia circular.
 */
function shortHistory(
  messages: ReadonlyArray<unknown>,
): Array<{ role: string; text: string }> {
  const turns: Array<{ role: string; text: string }> = []
  for (
    let index = messages.length - 1;
    index >= 0 && turns.length < HISTORY_LIMITS.turns;
    index -= 1
  ) {
    const message = messages[index] as { role?: string; content?: unknown }
    if (!message?.role) continue
    const text = extractText(message.content)
    if (!text) continue
    turns.unshift({ role: message.role, text })
  }
  return turns
}

/** `event.model` es un Model.Ref, no un Model.Info. */
function modelRef(model: unknown): {
  providerID: string
  id: string
  variant?: string
} {
  const candidate = model as
    | { providerID?: string; id?: string; modelID?: string; variant?: string }
    | undefined
  return {
    providerID: candidate?.providerID ?? 'unknown',
    id: candidate?.id ?? candidate?.modelID ?? 'unknown',
    variant: candidate?.variant,
  }
}

export default Plugin.define({
  id: 'effort-router',
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Partial<RouterConfig>
    const rawAgents = (options.agents ?? {}) as Partial<RouterConfig['agents']>
    const config: RouterConfig = {
      ...DEFAULT_CONFIG,
      ...options,
      jev: { ...DEFAULT_CONFIG.jev, ...(options.jev ?? {}) },
      local: { ...DEFAULT_CONFIG.local, ...(options.local ?? {}) },
      agentBase: { ...DEFAULT_CONFIG.agentBase, ...(options.agentBase ?? {}) },
      agents: {
        writers: Array.isArray(rawAgents.writers) ? rawAgents.writers.filter((v) => typeof v === 'string') : [...DEFAULT_CONFIG.agents.writers],
        bounded: Array.isArray(rawAgents.bounded) ? rawAgents.bounded.filter((v) => typeof v === 'string') : [...DEFAULT_CONFIG.agents.bounded],
        visual: Array.isArray(rawAgents.visual) ? rawAgents.visual.filter((v) => typeof v === 'string') : [...DEFAULT_CONFIG.agents.visual],
      },
    }
    // Validacion defensiva de opciones: valores invalidos no deben romper el
    // ranking de esfuerzo ni dejar la cadena en un estado raro.
    config.chain = (Array.isArray(config.chain) ? config.chain : [...DEFAULT_CONFIG.chain]).filter(
      (source): source is 'jev' | 'local' => source === 'jev' || source === 'local',
    )
    if (config.mode !== 'apply' && config.mode !== 'shadow') config.mode = DEFAULT_CONFIG.mode
    if (!EFFORT_ORDER.includes(config.ceiling)) config.ceiling = DEFAULT_CONFIG.ceiling
    if (config.speedBias !== 'off' && config.speedBias !== 'soft' && config.speedBias !== 'strong') {
      config.speedBias = DEFAULT_CONFIG.speedBias
    }
    if (!Number.isFinite(config.maxAttempts) || config.maxAttempts < 1) config.maxAttempts = DEFAULT_CONFIG.maxAttempts

    const journal = new Journal(config.journal)
    journal.rotateIfLarge()

    // `ctx.model` es el dominio del plugin; se captura fuera del hook para que
    // el nombre `model` del hook siga refiriendose al modelo de la request.
    const model = ctx.model

    // Precalentamiento bajo demanda.
    //
    // No se precalienta en `setup()`: esa funcion corre por cada instancia de
    // Location y se reinicia con cada recarga, asi que multiplicaba peticiones
    // (medido: 152 en un dia). Aqui se comprueba si el modelo ya esta cargado
    // antes de pedir nada, y una promesa a nivel de modulo evita duplicados
    // dentro del mismo proceso.
    if (config.local.warmOnStart && config.chain.includes('local')) {
      void ensureWarm(config.local.model, config.local.url, config.local.keepAlive)
    }

    console.log(
      `[effort-router] loaded mode=${config.mode} chain=${config.chain.join('>')} ceiling=${config.ceiling} journal=${journal.path}`,
    )

    // ---------------------------------------------------------------
    // Variante real del modelo: el esfuerzo en OpenCode ES la variante.
    //
    // `event.options.reasoningEffort` del hook `context` NO cambia la
    // variante con la que se resolvio el modelo; para los modelos cuyo nivel
    // vive en `body` (p. ej. ciertos modelos con presupuesto propio +
    // `chat_template_kwargs.enable_thinking`), el request salia como
    // `default` aunque el diario dijera `child-max effort=max`.
    //
    // `experimental.model.resolve` corre ANTES de `withVariant`/
    // `resolveModel` (packages/core/src/session/runner/model.ts) y devuelve
    // el Model.Ref que se va a resolver. Los plugins internos de OpenCode
    // usan este mismo hook para enrutar el modelo. Aqui se le pone la
    // variante maxima para:
    //   - R18: toda sesion hija (parentID o metadata de workflow-agent).
    //   - R19: la primaria que usa un modelo free.
    // El overlay real (settings/body/headers) lo aplica OpenCode al resolver
    // la variante, y el mensaje guardado queda con `variant: "max"`.
    // ---------------------------------------------------------------
    await ctx.session.hook('experimental.model.resolve', async (event) => {
      try {
        if (!config.enabled || config.mode !== 'apply') return

        const ev = event as {
          sessionID?: string
          agent?: string
          kind?: string
          model?: {
            providerID?: string
            id?: string
            modelID?: string
            variant?: string
          }
        }
        const sessionID = ev.sessionID ? String(ev.sessionID) : ''
        const providerID = ev.model?.providerID
        const modelID = ev.model?.id ?? ev.model?.modelID
        if (!sessionID || !providerID || !modelID) return

        const kind = String(ev.kind ?? 'primary')
        if (!config.classifyAuxiliary && (kind === 'title' || kind === 'compaction')) {
          return
        }

        const info = await resolveVariants(
          () => model.list(),
          providerID,
          modelID,
          variantCache,
        )
        const variants = info.variants
        if (!variants || variants.length === 0) return
        const top = topReasoningVariantOfModel(variants)
        if (top === undefined) return

        const parentID = await resolveParentID(event, ctx as never)
        const isChild = parentID !== undefined
        const label = `${providerID}/${modelID}`
        const free = await isFreeModel(() => model.list(), providerID, modelID)
        const routedByRouter = isRouterChosen(sessionID, parentID, label)
        let desired: string | undefined

        // Misma regla que el hook `context`: un hijo free va a maximo si
        // childMaxEffort o freeMax estan activos; la primaria free solo si
        // freeMax esta activo. Un modelo de pago nunca se toca aqui.
        const allowChildMax = isChild && (free || routedByRouter) && config.childMaxEffort !== false
        const allowFreeMax = free && config.freeMax !== false
        if (allowChildMax || allowFreeMax) desired = top.variant

        if (!desired) return

        const current = ev.model?.variant
        if (current === desired) return

        // Se reemplaza el ref (mismo proveedor/modelo) con la variante. OpenCode
        // detecta el cambio y resuelve con `withVariant(ref.variant)`, aplicando
        // el overlay de la variante y guardando el variant en el mensaje.
        ev.model = { ...(ev.model as Record<string, unknown>), variant: desired } as typeof ev.model
        rememberVariant(sessionID, desired)

        // Persistir la variante en la sesion: el `ev.model` solo aplica a esta
        // request; sin esto la sesion (y el selector/encabezado de la UI y los
        // turnos siguientes) sigue mostrando `variant: default`.
        try {
          await ctx.session.switchModel({
            sessionID: sessionID as never,
            model: { providerID, id: modelID, variant: desired } as never,
          })
        } catch (error) {
          // La request actual ya lleva la variante; se registra el fallo de UI.
          console.log(`[effort-router] switchModel failed: ${String(error)}`)
        }
      } catch (error) {
        console.log(`[effort-router] model.resolve hook failed: ${String(error)}`)
      }
    })

    await ctx.session.hook('context', async (event) => {
      try {
        if (!config.enabled) return

        // `kind` puede faltar segun la version; se normaliza.
        const kind = String((event as { kind?: unknown }).kind ?? 'primary')
        if (!config.classifyAuxiliary && (kind === 'title' || kind === 'compaction')) {
          return
        }

        const agent = String(event.agent)
        const ref = modelRef(event.model)
        const label = `${ref.providerID}/${ref.id}`

        // ¿Es una sesion hija? Un subagente SIEMPRE va al maximo de su modelo.
        //
        // Regla del usuario: el hijo no necesita que nadie clasifique su tarea.
        // Trabaja en segundo plano, sin supervision continua, y si se queda
        // corto de razonamiento el padre no lo corrige hasta que termina (o se
        // equivoca y hay que repetir el trabajo).
        //
        // Ademas elimina la causa del fallo real: el clasificador local cambio
        // de opinion a mitad de trabajo y degrado el nivel durante 13 turnos.
        // Un hijo no se reclasifica: nace en el maximo y ahi se queda.
        const parentID = await resolveParentID(event, ctx as never)
        const isChild = parentID !== undefined
        pruneState()

        // Se recuerda el modelo que traia la sesion ANTES de que el router la
        // toque. Es la red de seguridad del reintento: si el pool se queda sin
        // nada usable, se vuelve a este en vez de escalar a pago.
        //
        // Solo se guarda una vez. En una sesion HIJA se guarda el modelo REAL
        // del padre (session.get(parentID)), no el modelo inicial del hijo: si
        // no, `retry-parent` volveria al modelo que el router le puso al hijo
        // en vez de al del padre.
        const parentSessionID = parentOwner(parentID)
        if (!sessionParents.has(String(event.sessionID))) {
          let fallback: {
            ref: { providerID: string; id: string }
            label: string
            parentID?: string
          } = {
            ref: { providerID: ref.providerID, id: ref.id },
            label,
            ...(parentSessionID ? { parentID: parentSessionID } : {}),
          }
          if (isChild && parentID && parentID !== 'router-delegated') {
            try {
              const raw = await ctx.session.get({ sessionID: parentID })
              const wrapped = raw as { data?: { model?: { providerID?: string; id?: string; modelID?: string } } } | undefined
              const direct = raw as { model?: { providerID?: string; id?: string; modelID?: string } } | undefined
              const info = wrapped?.data ?? direct
              const parentModel = info?.model
              const pp = parentModel?.providerID
              const pm = parentModel?.id ?? parentModel?.modelID
              if (typeof pp === 'string' && pp && typeof pm === 'string' && pm) {
                fallback = {
                  ref: { providerID: pp, id: pm },
                  label: `${pp}/${pm}`,
                  ...(parentSessionID ? { parentID: parentSessionID } : {}),
                }
              }
            } catch {
              // best-effort: queda el modelo actual de la sesion como respaldo
            }
          }
          sessionParents.set(String(event.sessionID), fallback)
        }
        // `variant` puede venir como `"default"`, que NO es un nivel de
        // esfuerzo: su rango seria -1 y cualquier comparacion contra el
        // saldria cierta. Se normaliza a null para que no participe.
        const previous =
          ref.variant && rank(ref.variant as Effort) >= 0 ? ref.variant : null

        // Las variantes viven en el catalogo, no en el evento.
        const info = await resolveVariants(
          () => model.list(),
          ref.providerID,
          ref.id,
          variantCache,
        )

        const variants = info.variants
        const free = await isFreeModel(() => model.list(), ref.providerID, ref.id)
        const routedByRouter = isRouterChosen(String(event.sessionID), parentID, label)
        const childFreeMax =
          isChild && (free || routedByRouter) && config.childMaxEffort !== false

        // Un modelo sin variantes sigue siendo elegible: el hijo/primaria usa
        // su variante por defecto, sin forzar nada.
        if (!variants || variants.length === 0) {
          journal.write({
            at: new Date().toISOString(),
            sessionID: String(event.sessionID),
            agent,
            kind,
            source: childFreeMax ? 'child-default' : 'none',
            effort: null,
            previous,
            model: label,
            mode: config.mode,
            ...(childFreeMax
              ? { why: `parent=${parentID} model=default` }
              : { error: 'model-exposes-no-variants' }),
          })
          return
        }

        // R18: subagente con modelo FREE -> maximo de su modelo, sin clasificar
        // y sin aprender.
        //
        // Antes esta rama atrapaba a CUALQUIER hijo, incluido el que cae al
        // modelo de pago del padre o al que le piden un pago concreto. Ahora el
        // router de razonamiento solo se salta para hijos con modelo free; los
        // hijos en modelo de pago siguen abajo por el clasificador (tarea +
        // aprendizaje + piso), igual que la primaria de pago.
        if (childFreeMax) {
          const top = topReasoningVariantOfModel(variants)
          if (top === undefined) {
            journal.write({
              at: new Date().toISOString(),
              sessionID: String(event.sessionID),
              agent,
              kind,
              source: 'child-default',
              effort: null,
              previous,
              model: label,
              variants,
              why: `parent=${parentID} model=default`,
              mode: config.mode,
            })
            return
          }

          const pinnedPin = pendingFor(String(event.sessionID), parentID, label)
          const applied = variantForPin(pinnedPin?.effort, top, variants)
          const appliedEffort = isEffortVariant(applied) ? applied : undefined

          journal.write({
            at: new Date().toISOString(),
            sessionID: String(event.sessionID),
            agent,
            kind,
            source: 'child-max',
            effort: applied,
            previous,
            model: label,
            variants,
            why: `parent=${parentID}`,
            mode: config.mode,
          })

          if (applied !== previous && config.mode === 'apply') {
            const options = event.options as Record<string, unknown>
            if (options && typeof options === 'object' && appliedEffort !== undefined) {
              options.reasoningEffort = appliedEffort
            }
            rememberVariant(String(event.sessionID), applied)
          }

          if (appliedEffort !== undefined) {
            sessionFloors.set(`${String(event.sessionID)}|${agent}|${kind}`, appliedEffort)
          }
          return
        }

        const request = lastUserMessage(event.messages)
        const turnKey = turnKeyFor(String(event.sessionID), agent, request)
        const cached = turnCache.get(turnKey)
        const now = Date.now()

        let decided: Effort
        let source: string
        let why: string | undefined
        let ms: number | undefined

        // R19: primaria free -> MAXIMO de su modelo.
        //
        // Peticion del usuario: "todo max en free".
        //
        // No cuesta nada (es gratis), asi que no tiene sentido ahorrarle
        // razonamiento. Va ANTES del cache y del clasificador: no hay nada que
        // decidir, solo aplicar el maximo que el modelo acepte.
        //
        // Se comprueba con el catalogo (`isFreeModel`), no con el nombre: un
        // proveedor podria tener modelos gratis y de pago con nombres parecidos.
        const freeForMax =
          free || (isChild && routedByRouter && config.childMaxEffort !== false)
        if (freeForMax && config.freeMax !== false) {
          const top = topReasoningVariantOfModel(variants)
          if (top !== undefined) {
            const applied = top.variant
            const appliedEffort = isEffortVariant(applied) ? applied : undefined
            journal.write({
              at: new Date().toISOString(),
              sessionID: String(event.sessionID),
              agent,
              kind,
              source: 'free-max',
              effort: applied,
              previous,
              model: label,
              variants,
              why: isChild ? 'subagente free' : 'primaria free',
              mode: config.mode,
            })
            if (applied !== previous && config.mode === 'apply') {
              const options = event.options as Record<string, unknown>
              if (options && typeof options === 'object' && appliedEffort !== undefined) {
                options.reasoningEffort = appliedEffort
              }
              rememberVariant(String(event.sessionID), applied)
            }
            if (appliedEffort !== undefined) {
              sessionFloors.set(`${String(event.sessionID)}|${agent}|${kind}`, appliedEffort)
            }
            return
          }
        }

        // Si el router ya fijo este modelo al delegar, el nivel viene decidido:
        // el hijo no debe reclasificar lo que el padre ya eligio.
        //
        // La marca caduca: sin caducidad, el mismo modelo quedaria clavado en
        // `max` para siempre, incluso en turnos que ya no vienen del router.
        const pin = pendingFor(String(event.sessionID), parentID, label, now)
        const pinned = pin?.effort
        if (pinned && isEffortVariant(pinned) && !cached) {
          decided = pinned
          source = 'pool'
          why = `pool-pinned:${pinned}`
          turnCache.set(turnKey, { effort: decided, classifiedAt: now })
        } else if (cached && now - cached.classifiedAt < 10 * 60_000) {
          decided = cached.effort
          source = 'cache'
        } else {
          // Si ya hay una clasificacion en curso para este mismo turno, se
          // espera a esa en vez de lanzar otra. `turnCache` solo se rellena al
          // terminar, asi que sin esta guarda dos peticiones simultaneas del
          // mismo turno clasificaban las dos.
          let running = inFlight.get(turnKey)
          if (!running) {
            running = classify(config, {
              agent,
              kind,
              request,
              history: shortHistory(event.messages),
            })
            inFlight.set(turnKey, running)
            void running.finally(() => inFlight.delete(turnKey))
          }
          const { classification, failures, skipped } = await running

          // Los fallos se registran aunque luego responda otro backend: sin
          // esto, un clasificador caido se ve igual que uno que nunca se consulto.
          for (const failure of failures) {
            journal.write({
              at: new Date().toISOString(),
              sessionID: String(event.sessionID),
              agent,
              kind,
              source: `${failure.source}-failed`,
              effort: null,
              previous,
              model: label,
              mode: config.mode,
              error: failure.detail ? `${failure.reason}:${failure.detail}` : failure.reason,
            })
          }

          if (classification) {
            decided = classification.effort
            source = classification.source
            why = classification.why
            ms = classification.ms
          } else {
            // Respaldo estatico: el clasificador no respondio, se usa el perfil
            // del agente. Es la funcion del router de la primaria: ajustar el
            // razonamiento cuando el clasificador no puede decidir.
            decided = baseFor(config, agent)
            source = 'static'
          }

          // Saltos del circuit breaker: el clasificador no se consulto porque
          // esta temporalmente descartado. Se registra una vez por turno.
          for (const id of skipped) {
            journal.write({
              at: new Date().toISOString(),
              sessionID: String(event.sessionID),
              agent,
              kind,
              source: `${id}-skipped`,
              effort: null,
              previous,
              model: label,
              mode: config.mode,
              error: 'circuit-open',
            })
          }

          turnCache.set(turnKey, { effort: decided, classifiedAt: now })
        }

        // Techo propio. `config.ceiling` es el limite para decisiones del
        // CLASIFICADOR (sesion principal). Un `pool-pinned` viene del router de
        // subagentes y ya eligio el maximo del modelo elegido: no se recorta.
        let target = source === 'pool' ? decided : clamp(decided, config.ceiling)
        if (!config.allowRaise && source !== 'pool' && previous && rank(target) > rank(previous as Effort)) {
          target = previous as Effort
        }

        // Suelo aprendido: si el usuario corrigio antes para este agente y
        // naturaleza, no se baja de ahi. Sube por correccion, baja por turno limpio.
        //
        // La clave NO lleva el modelo (ver learn.ts): si lo llevara, una
        // correccion aprendida con un modelo se perderia al rotar a otro,
        // que es justo cuando mas falta hace.
        //
        // Se resuelve con `clampFloorToModel` (redondeo HACIA ARRIBA), no con
        // `clampToModel`. Un suelo que baja no es un suelo: `medium` en un modelo
        // con `low/high/max` se convertia en `low` y el aprendizaje no hacia nada.
        const floor = floorFor(learnKey(agent, kind))
        const floorApplied = floor ? clampFloorToModel(floor, variants) : undefined
        if (floorApplied && rank(floorApplied) > rank(target)) {
          target = floorApplied
          source = `${source}+learn`
        }

        // Suelo de SESION: dentro de la misma sesion, el razonamiento no baja.
        //
        // Caso real: un subagente de `implement` arranco en `high`, y 10 segundos
        // despues el clasificador local etiqueto el mismo trabajo como `research`
        // y lo dejo en `low` durante 13 turnos. El clasificador no es fiable
        // turno a turno y no debe poder degradar un trabajo ya empezado.
        //
        // `allowRaise: false` sigue mandando: si el usuario fijo un nivel, ese
        // manda y aqui no se sube por encima.
        const sessionKey = `${String(event.sessionID)}|${agent}|${kind}`
        const sessionPeak = sessionFloors.get(sessionKey)

        if (config.sessionFloor && source !== 'pool') {
          if (sessionPeak && rank(sessionPeak) > rank(target) && config.allowRaise === false) {
            // Sin permiso de subir, no se puede imponer el pico; solo se evita
            // que baje por debajo de lo que ya traia (`previous`).
            if (previous && rank(target) < rank(previous as Effort)) {
              target = clamp(previous as Effort, config.ceiling)
              source = `${source}+hold`
            }
          } else if (sessionPeak && rank(sessionPeak) > rank(target)) {
            target = clamp(sessionPeak, config.ceiling)
            source = `${source}+floor`
          }
        }

        const applied = clampToModel(target, variants)
        if (applied === undefined) {
          journal.write({
            at: new Date().toISOString(),
            sessionID: String(event.sessionID),
            agent,
            kind,
            source,
            effort: null,
            previous,
            model: label,
            variants,
            why,
            ms,
            mode: config.mode,
            error: 'no-compatible-variant',
          })
          return
        }

        const entry: JournalEntry = {
          at: new Date().toISOString(),
          sessionID: String(event.sessionID),
          agent,
          kind,
          source,
          effort: applied,
          previous,
          model: label,
          variants,
          why,
          ms,
          mode: config.mode,
        }

        // Se registra el pico de la sesion para que no se pueda degradar despues.
        const peak = sessionFloors.get(sessionKey)
        if (!peak || rank(applied) > rank(peak)) sessionFloors.set(sessionKey, applied)

        if (applied !== previous && config.mode === 'apply') {
          // Para hijos y primaria free la variante maxima ya la aplica el hook
          // `experimental.model.resolve` (overlay real de settings/body). Aqui
          // solo queda el caso de la primaria de pago, cuyo esfuerzo lo decide
          // el clasificador y se propaga como opcion semantica (providerOptions).
          const options = event.options as Record<string, unknown>
          if (options && typeof options === 'object') {
            options.reasoningEffort = applied
          }

          // Se recuerda lo enviado: el pie del mensaje de OpenChamber lee
          // `variant` del mensaje guardado, y solo mostrara el nivel si
          // coincide con lo que el proveedor recibio de verdad.
          rememberVariant(String(event.sessionID), applied)
        }

        journal.write(entry)
      } catch (error) {
        // Un fallo del router nunca debe romper una peticion.
        console.log(`[effort-router] context hook failed: ${String(error)}`)
      }
    })

    // Deteccion de correcciones: cierra el bucle de aprendizaje.
    //
    // `prompt` corre antes de admitir el mensaje, asi que aqui se ve el texto
    // nuevo y el anterior. Si el nuevo corrige, el esfuerzo que se aplico no
    // basto y se sube un paso para ese modelo y agente.
    await ctx.session.hook('prompt', async (event) => {
      try {
        if (!config.enabled) return

        const sessionID = String(event.sessionID)
        const prompt = event.prompt as { text?: unknown } | undefined
        const text = typeof prompt?.text === 'string' ? prompt.text : ''
        if (text.trim().length === 0) return

        // `prompt` corre ANTES de que `context` decida para este turno, asi que
        // lo disponible es la decision del turno anterior: exactamente la que
        // produjo la respuesta que el usuario esta corrigiendo.
        const last = recentFor(sessionID, 1)[0]
        if (!last?.model) {
          rememberPrompt(sessionID, text)
          return
        }

        const slash = last.model.indexOf('/')
        const providerID = slash > 0 ? last.model.slice(0, slash) : last.model
        const modelID = slash > 0 ? last.model.slice(slash + 1) : ''
        const learnId = learnKey(last.agent, 'primary')

        // Tres senales de que lo anterior no sirvio:
        //
        //  1. Correccion explicita ("no", "esta mal", "no era eso", "mejor
        //     asi", "faltó X"). Es la mas fiable.
        //  2. Repeticion del mismo pedido. Es la correccion IMPLICITA: si lo
        //     vuelve a pedir, lo anterior no salio bien. No adivina intencion,
        //     solo mide parecido.
        //
        // Cualquiera de las dos sube un escalon. Solo cuando ninguna se cumple
        // se cuenta el turno como limpio.
        const explicit = isCorrection(text)
        const repeated = !explicit && isRepeat(lastPromptFor(sessionID), text)

        // Correccion registrada: ademas de la primaria, se la apunta a los
        // SUBAGENTES que trabajaron en ese turno.
        //
        // Antes solo aprendia la primaria. Si el error lo cometia un hijo, la
        // correccion subia el nivel de `build` (el que delega) y no del agente
        // que de verdad fallo. `delegatedInLastTurn` recuerda las delegaciones
        // recientes de esta sesion para poder atribuirselas.
        if (explicit || repeated) {
          for (const child of delegatedInLastTurn(sessionID)) {
            const childKey = learnKey(child.agent, child.kind)
            bump(childKey)
            journal.write({
              at: new Date().toISOString(),
              sessionID,
              agent: child.agent,
              kind: 'learn',
              source: repeated ? 'repeat-child' : 'correction-child',
              effort: floorFor(childKey) ?? null,
              previous: null,
              model: child.model,
              why: `delegado ${Math.round((Date.now() - child.at) / 1000)}s antes`,
              mode: config.mode,
            })
          }
        }

        if (explicit || repeated) {
          const next = bump(learnId)
          journal.write({
            at: new Date().toISOString(),
            sessionID,
            agent: last.agent,
            kind: 'learn',
            source: repeated ? 'repeat' : 'correction',
            effort: next,
            previous: last.effort,
            model: last.model,
            why: text.slice(0, 80),
            mode: config.mode,
          })
        } else {
          // Turno limpio: el contador baja uno. Un mal dia no encarece para siempre.
          decay(learnId)
        }

        rememberPrompt(sessionID, text)
      } catch (error) {
        console.log(`[effort-router] prompt hook failed: ${String(error)}`)
      }
    })

    // Comando de diagnostico: responde con lo que la SESION tiene ahora,
    // no con lo que el router creia. Sirve para detectar si el cambio no se aplico.
    await ctx.command.transform((editor) => {
      editor.add({
        name: 'effort-router',
        description: 'Muestra el estado del router de esfuerzo y la ultima decision de esta sesion',
        async execute(input) {
          const sessionID = (input as { sessionID?: string })?.sessionID
          let sessionModel: unknown
          try {
            const session = await ctx.session.get({ sessionID: sessionID as never })
            sessionModel = (session as { data?: { model?: unknown } })?.data?.model
          } catch {
            sessionModel = undefined
          }
          return {
            content: buildReport(
              sessionID ?? '',
              sessionModel as { providerID?: string; id?: string; variant?: string } | undefined,
            ),
          }
        },
      })

      // Comando de catalogo: fuerza la relectura del catalogo.
      //
      // El cache dura 15 minutos. Cuando se anade un modelo free y se quiere
      // usar ya, este comando evita esperar. Tambien se puede usar el hook
      // `model.updated`, pero `effect` no es importable desde el plugin.
      editor.add({
        name: 'effort-router-modelos',
        description: 'Fuerza la relectura del catalogo de modelos y muestra cuantos entran al pool',
        async execute() {
          invalidateCandidates()
          const all = await loadCandidates(() => model.list(), { force: true })
          const valid = all.filter((c) => c.tools && c.context >= 128_000)
          const top = [...valid].sort((a, b) => a.capability - b.capability).slice(0, 5)

          return {
            content: [
              `catalogo releido: ${all.length} free`,
              `entran al pool: ${valid.length}`,
              '',
              'los 5 mas baratos:',
              ...top.map(
                (c) =>
                  `  ${c.providerID}/${c.modelID}  cap=${c.capability.toFixed(1)}  ${Math.round(c.context / 1000)}K`,
              ),
            ].join('\n'),
          }
        },
      })

      // Comando de rapidez: enciende, apaga o muestra el criterio.
      //
      // Existe porque el usuario quiere poder activarlo "si tiene prisa" sin
      // editar el config ni reiniciar. Acepta `off`, `soft` o `strong`.
      editor.add({
        name: 'effort-router-rapido',
        description: 'Cambia cuanto pesa la rapidez al elegir modelo de subagente (off | soft | strong)',
        async execute(input) {
          const arg = String((input as { arguments?: unknown })?.arguments ?? '')
            .trim()
            .toLowerCase()

          if (arg === 'off' || arg === 'soft' || arg === 'strong') {
            config.speedBias = arg
            return {
              content: [
                `rapidez = ${arg}`,
                arg === 'off'
                  ? 'La rapidez se ignora. Se elige solo por capacidad y contexto.'
                  : arg === 'soft'
                    ? 'La rapidez desempata entre modelos casi iguales (0-4 puntos).'
                    : 'La rapidez pesa mas, para cuando hay prisa (0-16 puntos, sin superar a la capacidad).',
              ].join('\n'),
            }
          }

          return {
            content: [
              `rapidez = ${config.speedBias}`,
              '',
              'Uso: /effort-router-rapido off|soft|strong',
              '',
              'off    → ignorar la rapidez (por defecto)',
              'soft   → desempatar entre modelos casi iguales',
              'strong → preferir el rapido cuando hay prisa',
              '',
              'Cambia en caliente; no hace falta reiniciar.',
            ].join('\n'),
          }
        },
      })
    })

    // ---------------------------------------------------------------
    // Fase 3: rotacion de modelo en la PRIMARIA al fallar.
    //
    // Reglas (definidas con el usuario, 2026-12-02):
    //
    //   A. Si el error indica que el modelo NUNCA llego a correr (cuota, auth,
    //      proveedor caido, request invalida), se cambia de modelo al PRIMER
    //      fallo. Reintentar contra un proveedor que ya dijo que no solo gasta
    //      tiempo.
    //
    //   B. Si el modelo SI corrio y fallo a mitad (timeout, error interno,
    //      salida invalida), se le dan hasta `maxAttempts` intentos antes de
    //      rotar. Un fallo transitorio no debe costar el modelo.
    //
    //   C. Si no queda ningun modelo usable, se cae al modelo del PADRE. Nunca
    //      a pago.
    //
    // El mecanismo: en cada reintento OpenCode vuelve a llamar a
    // `context.load()`, que hace `store.get(sessionID)` y RELEE el modelo de la
    // sesion (packages/core/src/session/runner/llm.ts). Por eso `switchModel`
    // aqui surte efecto en el intento siguiente.
    // ---------------------------------------------------------------
    await ctx.session.hook('retry', async (event) => {
      try {
        if (!config.enabled || config.mode !== 'apply') return
        if (config.retrySwitch === false) return

        const ev = event as {
          sessionID?: string
          model?: { providerID?: string; id?: string }
          attempt?: number
          error?: unknown
          decision?: { retry: boolean; delay?: number }
        }
        const sessionID = ev.sessionID
        const providerID = ev.model?.providerID
        const modelID = ev.model?.id
        if (!sessionID || !providerID || !modelID) return

        const failed = `${providerID}/${modelID}`
        pruneState()

        // ¿Lo eligio este router para ESTA sesion (o para su padre si es hija)?
        // Solo entonces se rota. Un modelo fijado por el usuario nunca se toca,
        // aunque otra sesion haya elegido el mismo modelo antes.
        let retryParentID = sessionParents.get(String(sessionID))?.parentID
        if (!retryParentID) {
          retryParentID = parentOwner(await resolveParentID({ sessionID: String(sessionID) }, ctx as never))
        }
        if (!isRouterChosen(String(sessionID), retryParentID, failed)) {
          journal.write({
            at: new Date().toISOString(),
            sessionID: String(sessionID),
            agent: 'primary',
            kind: 'retry',
            source: 'retry-skip',
            effort: null,
            previous: null,
            model: failed,
            why: 'not-router-chosen',
            mode: config.mode,
          })
          return
        }

        // Cuenta de intentos.
        //
        // El evento trae `attempt` de la politica de reintento de OpenCode, que
        // se reinicia en cada turno. Esa es la fuente preferida: con el contador
        // propio, tres fallos separados por turnos exitosos acabarian rotando el
        // modelo sin motivo.
        //
        // El mapa queda como respaldo para cuando `attempt` no venga.
        const fromEvent = typeof ev.attempt === 'number' && Number.isFinite(ev.attempt) && ev.attempt > 0
          ? ev.attempt
          : undefined
        const attempts = fromEvent ?? (retryAttempts.get(sessionID) ?? 0) + 1
        if (fromEvent === undefined) retryAttempts.set(sessionID, attempts)
        else retryAttempts.delete(sessionID)

        // A: no llego a correr -> rotar YA (limite 1).
        // B: corrio y fallo  -> margen hasta maxAttempts.
        const neverRan = didNotStart(ev.error)
        const limit = neverRan ? 1 : config.maxAttempts

        journal.write({
          at: new Date().toISOString(),
          sessionID: String(sessionID),
          agent: 'primary',
          kind: 'retry',
          source: neverRan ? 'retry-never-ran' : 'retry-ran',
          effort: null,
          previous: failed,
          model: failed,
          why: `attempt ${attempts}/${limit}${neverRan ? ' no-start' : ''}`,
          mode: config.mode,
          error: describeError(ev.error),
          errorDetail: describeErrorDetail(ev.error),
        })

        // Todavia tiene margen: se mantiene el modelo y el reintento sigue.
        if (attempts < limit) return

        // Se agoto: se marca el modelo como fallido con la ventana que toque.
        const text = safeString(ev.error).toLowerCase()
        recordOutcome(failed, { status: 'error', error: ev.error })

        // Aunque su cooldown global expire (5 min para timeout, 10 min para
        // broken), esta sesion no lo vuelve a intentar durante 60 min.
        markRecentlyFailed(String(sessionID), failed)

        const candidates = await loadCandidates(() => model.list())
        const usablePool = candidates.filter((c) => c.context >= MIN_CONTEXT_RETRY)

        // Se prefiere el mismo nivel de capacidad que el que fallo, para no
        // degradar la sesion al recuperarla.
        const failedRef = candidates.find(
          (c) => c.providerID === providerID && c.modelID === modelID,
        )
        // El reemplazo conserva los rasgos que la tarea necesita. Caso real:
        // un modelo con vision fallo por EOL y el retry eligio uno solo texto
        // para un hijo que tenia que leer una imagen.
        const requireVision = failedRef?.vision === true
        const requireTools = failedRef?.tools === true
        const targetCap = failedRef?.capability
        // Cualquier free usable puede ser reemplazo, tenga o no variantes de
        // esfuerzo: en los que no exponen niveles se usa su variante maxima
        // (`thinking` o default) sin descartarlos.
        const ordered = [...usablePool]
          .filter((c) => (!requireVision || c.vision) && (!requireTools || c.tools))
          .filter((c) => !isRecentlyFailed(String(sessionID), `${c.providerID}/${c.modelID}`))
          .sort((a, b) => {
            if (targetCap === undefined) return b.capability - a.capability
            return Math.abs(a.capability - targetCap) - Math.abs(b.capability - targetCap)
          })

        // Se prefiere otro proveedor si la capacidad es parecida: un fallo de
        // proveedor (transport/internal) no deberia invitar a probar
        // otros modelos del mismo proveedor primero.
        const closeEnough = (c: Candidate) =>
          targetCap === undefined || Math.abs(c.capability - targetCap) <= PROVIDER_DIVERSITY_TOLERANCE
        const differentProvider = ordered.find(
          (c) =>
            c.providerID !== providerID &&
            closeEnough(c) &&
            usable(c) &&
            `${c.providerID}/${c.modelID}` !== failed,
        )
        const next =
          differentProvider ??
          ordered.find(
            (c) =>
              usable(c) &&
              `${c.providerID}/${c.modelID}` !== failed &&
              !isRecentlyFailed(String(sessionID), `${c.providerID}/${c.modelID}`),
          )

        // C: sin reemplazo usable -> modelo del PADRE (nunca a pago).
        if (!next) {
          const parent = sessionParents.get(sessionID)
          retryAttempts.delete(sessionID)

          if (parent) {
            await ctx.session.switchModel({
              sessionID: sessionID as never,
              model: parent.ref as never,
            })
            // `invalid-request` (p. ej. 410) no es reintentable para OpenCode;
            // tras cambiar de modelo hay que forzar el reintento o el turno
            // muere con el error viejo. Mismo patron que los plugins de
            // proveedor de OpenCode.
            ev.decision = { retry: true, delay: 0 }
            journal.write({
              at: new Date().toISOString(),
              sessionID: String(sessionID),
              agent: 'primary',
              kind: 'retry',
              source: 'retry-parent',
              effort: null,
              previous: failed,
              model: parent.label,
              why: `no-replacement-fall-back-to-parent${requireVision ? ' vision' : ''}`,
              mode: config.mode,
            })
            return
          }

          // Sin padre conocido y sin pool: se deja el reintento normal.
          journal.write({
            at: new Date().toISOString(),
            sessionID: String(sessionID),
            agent: 'primary',
            kind: 'retry',
            source: 'retry-exhausted',
            effort: null,
            previous: failed,
            model: 'parent',
            why: 'no-replacement',
            mode: config.mode,
            error: text.slice(0, 120),
          })
          return
        }

        const nextVariant = next.maxVariant ?? next.maxEffort
        const appliedNextVariant = nextVariant && nextVariant !== 'default' ? nextVariant : undefined
        await ctx.session.switchModel({
          sessionID: sessionID as never,
          model: {
            providerID: next.providerID,
            id: next.modelID,
            ...(appliedNextVariant === undefined ? {} : { variant: appliedNextVariant }),
          } as never,
        })

        // Forzar el reintento aunque OpenCode haya marcado el error como no
        // reintentable: el turno ya tiene un modelo distinto y debe correr.
        ev.decision = { retry: true, delay: 0 }

        retryAttempts.delete(sessionID)
        markRouterModel(String(sessionID), `${next.providerID}/${next.modelID}`, appliedNextVariant)
        journal.write({
          at: new Date().toISOString(),
          sessionID: String(sessionID),
          agent: 'primary',
          kind: 'retry',
          source: 'retry-switch',
          effort: appliedNextVariant ?? null,
          previous: failed,
          model: `${next.providerID}/${next.modelID}`,
          why: `replacement after ${attempts} attempt(s)${requireVision ? ' vision' : ''}`,
          mode: config.mode,
          contextTokens: next.context,
        })
      } catch (error) {
        // Un fallo al rotar nunca debe impedir el reintento normal.
        console.log(`[effort-router] retry hook failed: ${String(error)}`)
      }
    })

    // ---------------------------------------------------------------
    // Fase 2: modelo para subagentes.
    //
    // `tool.execute.before` es el unico punto que cruza proveedores.
    // Solo actua sobre agentes acotados; el resto se queda con el padre.
    // ---------------------------------------------------------------
    await ctx.tool.hook('execute.before', async (event) => {
      try {
        if (!config.enabled || config.mode !== 'apply') return

        // La tool se llama `opencode.tool.subagent` en el catalogo. Comparar
        // solo contra "subagent" hacia que ninguna delegacion se viera.
        if (!isSubagentTool(event.tool)) return

        const input = event.input as
          | { agent?: unknown; prompt?: unknown; model?: unknown }
          | undefined
        if (!input || typeof input.agent !== 'string') return

        // El modelo del padre sale de su sesion; se lee una vez por delegacion.
        //
        // `session.get` puede devolver el objeto envuelto en `{ data }` o
        // directo, segun la version del SDK. Se aceptan ambas formas: quedarse
        // solo con una fue la causa de `parent-unknown` en todas las
        // delegaciones de escritura.
        let parentModel: string | undefined
        try {
          const raw = (await ctx.session.get({ sessionID: event.sessionID })) as unknown
          const wrapped = raw as { data?: { model?: unknown } } | undefined
          const direct = raw as { model?: unknown } | undefined
          const info =
            (wrapped?.data as { model?: unknown } | undefined) ?? direct ?? undefined
          const model = info?.model as { providerID?: string; id?: string } | undefined
          if (model?.providerID && model.id) parentModel = `${model.providerID}/${model.id}`
        } catch {
          parentModel = undefined
        }

        // Si el padre no se pudo leer, se deja constancia de la forma recibida:
        // sin esto, `parent-unknown` no dice si fallo el SDK o el mapeo.
        if (!parentModel) {
          journal.write({
            at: new Date().toISOString(),
            sessionID: String(event.sessionID),
            agent: input.agent,
            kind: 'debug-parent',
            source: 'subagent',
            effort: null,
            previous: null,
            model: 'unresolved',
            why: 'session.get no expuso model.providerID/id',
            mode: config.mode,
          })
        }

        const candidates = await loadCandidates(() => model.list())
        // Catalogo completo (incluye pago) para R1 (modelo pedido explicito) y
        // para comparar la capacidad del padre.
        const all = await loadAllModels(() => model.list())

        let parentCandidate: Candidate | undefined
        if (parentModel) {
          const [pp, ...rest] = parentModel.split('/')
          const pm = rest.join('/')
          const found = all.find((c) => c.providerID === pp && c.modelID === pm)
          if (found) parentCandidate = found
        }

        const promptText = typeof input.prompt === 'string' ? input.prompt : ''
        const agentKind = classifyAgent(input.agent, config.agents)

        // Escritores Y acotados necesitan categoria y tamano: los acotados
        // eligen banda de ventana (R6), los escritores capacidad (R7). El
        // TAMANO decide la ventana; la DIFICULTAD, el margen.
        //
        // Solo los del sistema y los desconocidos no se clasifican.
        let taskCategory: TaskCategory | undefined
        let taskSize: TaskSize | undefined
        let categorySource: string | undefined
        let categoryMs: number | undefined
        if (agentKind === 'writer' || agentKind === 'bounded') {
          const resolved = await resolveCategory(config, {
            agent: input.agent,
            prompt: promptText,
          })
          taskCategory = resolved.category
          categorySource = resolved.source
          categoryMs = resolved.ms

          // El tamano se estima de las senales del prompt. Es barato (sin red)
          // y no depende del clasificador: son dos ejes distintos.
          taskSize = heuristicSize(promptText)
        }

        const choice = decideSubagent(
          {
            agent: input.agent,
            prompt: promptText,
            model: typeof input.model === 'string' ? input.model : undefined,
          },
          {
            candidates,
            allModels: all,
            parentModel,
            parentCandidate,
            taskCategory,
            taskSize,
            speedBias: config.speedBias,
            roles: config.agents,
          },
        )

        // El padre pidio un modelo que no existe: se sustituyo por uno valido.
        //
        // Antes se respetaba y el hijo moria con "Model is not available" sin
        // arrancar. Se registra `parent-model-missing` para que se vea que la
        // eleccion del padre era invalida, no que el router se equivocara.
        const asked = typeof input.model === 'string' ? input.model.trim() : ''
        const askedMissing =
          choice.kind === 'set' &&
          asked.length > 0 &&
          !all.some((c) => `${c.providerID}/${c.modelID}` === asked)

        journal.write({
          at: new Date().toISOString(),
          sessionID: String(event.sessionID),
          agent: input.agent,
          kind: 'subagent',
          source: choice.kind === 'set' ? 'pool' : 'leave',
          effort: choice.kind === 'set' ? choice.effort : null,
          previous: asked.length > 0 ? asked : null,
          model: choice.kind === 'set' ? choice.model : (parentModel ?? 'parent'),
          why: askedMissing ? `parent-model-missing:${asked} → ${choice.reason}` : choice.reason,
          mode: config.mode,
          taskKind: agentKind,
          taskCategory,
          taskSize,
          categorySource,
          speedBias: config.speedBias,
          ms: categoryMs,
          needsVision: needsVision(input.agent, promptText, config.agents),
          ...(choice.kind === 'set' ? chosenTraits(choice.model, candidates, parentCandidate) : {}),
        })

        if (choice.kind === 'set') {
          // Se muta el input de la herramienta: el hijo nace con ese modelo.
          ;(input as { model?: string }).model = choice.model
          // El razonamiento va por las opciones del hijo, no aqui: el hijo abre
          // su propia sesion y aplica el nivel cuando `context` corre en ella.
          // La marca se asocia a la sesion del padre que delego; el contexto del
          // hijo la busca usando su `parentID`.
          markRouterModel(
            String(event.sessionID),
            choice.model,
            choice.effort === 'default' ? undefined : choice.effort,
          )
          // Se recuerda la delegacion para poder atribuirle una correccion
          // posterior del usuario (el hijo no recibe sus prompts).
          rememberDelegation(String(event.sessionID), {
            agent: input.agent,
            kind: agentKind,
            model: choice.model,
            at: Date.now(),
          })
        }
      } catch (error) {
        console.log(`[effort-router] subagent hook failed: ${String(error)}`)
      }
    })

    // Cierra el registro de la delegacion.
    //
    // La tool `subagent` devuelve exito en cuanto el hijo arranca en segundo
    // plano, asi que este hook casi siempre ve `status: 'completed'` aunque el
    // hijo falle despues (cuota, EOL). Por eso un `completed` aqui NO es exito
    // del modelo: antes se llamaba a `recordOutcome(completed)`, que borraba
    // la salud del modelo y hacia que un modelo EOL volviera al pool. Solo un
    // error del propio tool alimenta el breaker aqui; el fallo real del hijo
    // lo registra el hook `retry` de su sesion.
    await ctx.tool.hook('execute.after', async (event) => {
      try {
        if (!isSubagentTool(event.tool)) return
        const input = event.input as { model?: unknown; agent?: unknown } | undefined
        const model = typeof input?.model === 'string' ? input.model : undefined
        if (!model) return

        const status = event.status === 'completed' ? 'completed' : 'error'
        journal.write({
          at: new Date().toISOString(),
          sessionID: String(event.sessionID),
          agent: typeof input?.agent === 'string' ? input.agent : 'subagent',
          kind: 'outcome',
          source: 'tool-after',
          effort: null,
          previous: null,
          model,
          why: `tool-${status}`,
          mode: config.mode,
          error: status === 'error' ? String((event as { error?: unknown }).error ?? 'unknown').slice(0, 200) : undefined,
        })

        if (status === 'error') {
          recordOutcome(model, { status: 'error', error: (event as { error?: unknown }).error })
        }
      } catch (error) {
        console.log(`[effort-router] subagent after failed: ${String(error)}`)
      }
    })

    // NOTA: el aprendizaje por compactacion (`session.compaction.ended`) se
    // retiro.
    //
    // El evento se sirve como Effect Stream, no como AsyncIterable, y
    // consumirlo con `for await` deja un ciclo vivo que interactua mal con el
    // runtime del servidor: OpenChamber quedaba inutilizable al cargar el
    // plugin. No compensa el riesgo por una senal que solo afina un umbral.
    //
    // El aprendizaje por correccion del usuario (hook `prompt`) sigue activo y
    // no depende de este stream.


    return () => {
      turnCache.clear()
      variantCache.clear()
      inFlight.clear()
      routerModels.clear()
      retryAttempts.clear()
      retryFailed.clear()
      sessionParents.clear()
      sessionFloors.clear()
      delegations.clear()
      delegatedSessionIDs.clear()
    }
  },
})
