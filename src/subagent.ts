/**
 * Decision de modelo para subagentes.
 *
 * Punto de entrada: `tool.execute.before` con `tool === "subagent"`.
 * Es el UNICO hook que cruza proveedores: `experimental.model.resolve` solo
 * sustituye modelos dentro del mismo proveedor (verificado en el codigo fuente
 * de OpenCode, `session/runner/model.ts`).
 *
 * REGLAS. Se aplican a TODA delegacion, sin excepciones por nombre de agente.
 * Se evaluan en este orden; la primera que decide, manda.
 *
 *   R1  El padre manda. Si quien delega ya fijo `model`, no se toca.
 *   R2  Solo free. Nunca se elige un modelo de pago.
 *   R3  Con herramientas. Un subagente sin tool-calling no puede leer archivos
 *       ni ejecutar nada: se descarta siempre.
 *   R4  Con vision si hace falta. Si la tarea o el agente trabajan con
 *       imagenes (leer un PNG, un contact sheet, un mockup), el elegido debe
 *       aceptar `image` como entrada. Si no hay ninguno, no se toca.
 *   R5  Clasificacion por naturaleza de la tarea:
 *         acotada  -> auditar, probar, revisar, automatizar
 *         escritor -> codigo, arquitectura, plan, diseno, contenido
 *         sistema  -> agentes primarios (build, plan, general): no se tocan
 *         desconocido -> no se toca (conservador)
 *   R6  Acotadas: el modelo MENOS capaz que sirva. No gastar buenos modelos
 *       en trabajo cuyo resultado se comprueba.
 *   R7  Escritores: el modelo MAS capaz que sirva.
 *   R8  Escritores exigen inteligencia parecida o superior al padre.
 *   R9  Escritores exigen contexto >= min(padre, 1M).
 *   R10 Acotadas exigen contexto >= 128K.
 *   R11 Razonamiento al MAXIMO que acepte el modelo elegido (no el del padre):
 *       nivel de esfuerzo mas alto, `thinking` si es un toggle, o default si
 *       el modelo no expone variantes (no se descarta por eso).
 *   R12 Si el pool no ofrece nada valido, se deja el modelo del padre. Nunca
 *       se escala a pago.
 *   R13 Rotacion por salud: agotado 1h, roto 10min, trabado 5min.
 */

import type { Candidate } from './pool.ts'
import { pick, recordBroken, recordEol, recordExhausted, recordStuck, recordSuccess, usable } from './pool.ts'
import type { SpeedBias } from './speed.ts'
import { speedPenalty } from './speed.ts'

/**
 * Elige el mejor candidato teniendo en cuenta (opcionalmente) la rapidez.
 *
 * `mode: 'max'` -> el mas capaz efectivo: `capability - penalti`.
 * `mode: 'min'` -> el mas barato efectivo: `capability + penalti`.
 *
 * La asimetria es deliberada: en 'min' hay que SUMAR el penalti del lento, no
 * restarlo. Restarlo hacia que el lento pareciera mas barato y ganara, que es
 * exactamente lo contrario de lo que se busca.
 *
 * El penalti es pequeno por diseno (tope de 8 puntos sobre una escala de 85-110),
 * asi que solo cambia el resultado entre modelos casi empatados.
 */
function bestBy(
  candidates: ReadonlyArray<Candidate>,
  bias: SpeedBias,
  mode: 'max' | 'min',
): Candidate | undefined {
  if (candidates.length === 0) return undefined

  const score = (c: Candidate) => {
    const penalty = speedPenalty(bias, c.providerID, c.modelID)
    return mode === 'max' ? c.capability - penalty : c.capability + penalty
  }

  return candidates.reduce((best, current) => {
    const a = score(current)
    const b = score(best)
    if (a === b) {
      // Desempate estable: a igual puntuacion, el de mas contexto.
      return current.context > best.context ? current : best
    }
    return mode === 'max' ? (a > b ? current : best) : a < b ? current : best
  })
}

/** Roles de agentes configurables (defaults genericos de OpenCode). */
export type AgentRoles = {
  writers?: readonly string[]
  bounded?: readonly string[]
  visual?: readonly string[]
}

export const DEFAULT_AGENT_ROLES: AgentRoles = {
  writers: ['general'],
  bounded: ['explore'],
  visual: [],
}

/** Agentes del sistema: primarios y auxiliares de OpenCode. No se tocan. */
const SYSTEM = new Set(['build', 'plan', 'compaction', 'title', 'summary'])

function normSet(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map((v) => v.toLowerCase()))
}

/** Naturaleza de la tarea delegada, segun el agente. */
export type TaskKind = 'bounded' | 'writer' | 'system' | 'unknown'

/**
 * Clasifica la delegacion. Sin excepciones por nombre: o es acotada, o es
 * escritora, o es del sistema, o es desconocida (y entonces no se toca).
 */
export function classifyAgent(agent: string, roles: AgentRoles = DEFAULT_AGENT_ROLES): TaskKind {
  const id = agent.toLowerCase()
  if (SYSTEM.has(id)) return 'system'
  if (normSet(roles.bounded).has(id)) return 'bounded'
  if (normSet(roles.writers).has(id)) return 'writer'
  return 'unknown'
}

export function isBounded(agent: string, roles: AgentRoles = DEFAULT_AGENT_ROLES): boolean {
  const id = agent.toLowerCase()
  if (SYSTEM.has(id)) return false
  return normSet(roles.bounded).has(id)
}

/** Herramienta de delegacion: acepta nombre corto o id completo. */
export function isSubagentTool(tool: string): boolean {
  const id = tool.toLowerCase()
  return id === 'subagent' || id.endsWith('.subagent') || id.endsWith('/subagent')
}

export function isWriter(agent: string, roles: AgentRoles = DEFAULT_AGENT_ROLES): boolean {
  const id = agent.toLowerCase()
  if (SYSTEM.has(id)) return false
  return normSet(roles.writers).has(id)
}

/** Agentes visuales configurables + pistas de imagen en el prompt. */
const VISION_HINTS =
  /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif)\b|imagen|imagenes|screenshot|captura|mockup|maqueta|contact ?sheet|miniatura|thumbnail|vision|foto|fotografia|render|carrusel|carousel/i

export function needsVision(
  agent: string,
  prompt: string,
  roles: AgentRoles = DEFAULT_AGENT_ROLES,
): boolean {
  if (normSet(roles.visual).has(agent.toLowerCase())) return true
  return VISION_HINTS.test(prompt)
}


export type SubagentChoice =
  | { readonly kind: 'leave'; readonly reason: string }
  | { readonly kind: 'set'; readonly model: string; readonly effort: string; readonly reason: string }

export type SubagentInput = {
  readonly agent: string
  readonly prompt: string
  readonly model?: string
}

export type SelectionContext = {
  readonly candidates: ReadonlyArray<Candidate>
  readonly roles?: AgentRoles
  /**
   * Catalogo completo (incluye modelos de pago). Se usa para validar R1: un
   * padre puede pedir un modelo de pago especifico y debe respetarse; validar
   * solo contra `candidates` (free) hacia que se tratara como inexistente.
   */
  readonly allModels?: ReadonlyArray<Candidate>
  readonly parentModel: string | undefined
  /** El padre como candidato, para comparar capacidad. */
  readonly parentCandidate: Candidate | undefined
  /**
   * Categoria de la tarea, si el clasificador la dio. Mide DIFICULTAD.
   *
   * `trivial`/`research` bajan la exigencia de capacidad a los escritores: una
   * tarea de una linea no necesita el modelo mas capaz del pool.
   */
  readonly taskCategory?: TaskCategory
  /**
   * Tamano de la tarea. Mide CUANTO ABARCA, no cuan dificil es.
   *
   * Decide la ventana de contexto. Si falta, se deduce de la categoria: es una
   * aproximacion, no una medida.
   */
  readonly taskSize?: TaskSize
  /**
   * Cuanto pesa la rapidez. Criterio debil y opcional.
   *
   * Por defecto `'off'`: no interviene. `'soft'` desempata entre modelos casi
   * iguales; `'strong'` pesa cuando el usuario tiene prisa. Nunca supera a la
   * capacidad ni al contexto.
   */
  readonly speedBias?: SpeedBias
}

/** Las mismas cuatro categorias que usa la primaria. */
export type TaskCategory = 'trivial' | 'research' | 'implement' | 'hard'

/**
 * TAMANO de la tarea: eje DISTINTO de la dificultad.
 *
 * Regla del usuario: "no depende de lo dificil que sea, tambien depende de lo
 * grande de la tarea". Son dos cosas independientes:
 *
 *   - DIFICULTAD (TaskCategory): cuanto juicio exige. `trivial` vs `hard`.
 *   - TAMANO (TaskSize): cuanto abarca. Una linea vs un refactor de seis archivos.
 *
 * El TAMANO decide la ventana de contexto; la DIFICULTAD decide cuanto puede
 * ceder el modelo frente al padre.
 */
export type TaskSize = 'small' | 'medium' | 'large'

/** Contexto que se exige a un escritor de tarea grande: ventana amplia. */
const WRITER_CONTEXT = 1_000_000

/**
 * Contexto que se exige, segun el TAMANO de la tarea (no la dificultad).
 *
 * Regla del usuario: "no depende de lo dificil que sea, tambien depende de lo
 * grande". Un problema dificil de una sola funcion no necesita 1M; un refactor
 * facil de seis archivos si.
 *
 * IMPORTANTE: los umbrales siguen los saltos REALES del catalogo. Medido hoy:
 *
 *     200K  modelo-contexto-menor
 *     256K  modelo-intermedio
 *     262K  modelo-intermedio-b
 *   1000K  modelo-contexto-amplio
 *   1049K  modelo-contexto-amplio-b
 *
 * No hay NADA entre 262K y 1000K. Un umbral de 512K no selecciona nada: cae
 * siempre al de 1M. Por eso `medium` usa 262K (la banda real) en vez de 512K.
 *
 *   small  -> 256K.  Un archivo, una funcion, un parametro.
 *   medium -> 262K.  Varios archivos de un mismo modulo.
 *   large  -> 1M.    Todo el modulo, migracion, refactor completo.
 */
const WRITER_CONTEXT_BY_SIZE: Record<TaskSize, number> = {
  small: 256_000,
  medium: 262_000,
  large: WRITER_CONTEXT,
}

/**
 * Cuando puede ceder un escritor frente al padre, segun la DIFICULTAD.
 *
 * Cuanto mas trivial la tarea, mas margen se admite: el modelo puede ser menos
 * capaz porque el trabajo se comprueba de un vistazo.
 */
const WRITER_TOLERANCE_BY_CATEGORY: Record<TaskCategory, number> = {
  trivial: 25,
  research: 15,
  implement: 1.5,
  hard: 1.5,
}

/** Tamano por defecto cuando no se puede estimar. */
function fallbackSize(category: TaskCategory): TaskSize {
  if (category === 'trivial' || category === 'research') return 'small'
  if (category === 'hard') return 'large'
  return 'medium'
}


/**
 * ¿El free es al menos tan capaz como el padre, en inteligencia Y memoria?
 *
 * Ambas condiciones son obligatorias. Un modelo con `max` de razonamiento pero
 * la mitad de contexto no sirve para escribir: se quedaria sin ventana a mitad
 * de la tarea.
 */
function atLeastAsCapable(
  free: Candidate,
  parent: Candidate | undefined,
): boolean {
  // Sin datos del padre no se puede comparar: se es conservador y no se toca.
  if (!parent) return false
  return free.capability >= parent.capability && free.context >= parent.context
}

/**
 * Filtro comun a TODA rama: un modelo que se pueda usar de verdad.
 *
 *  - free            (R2)
 *  - con herramientas (R3)  -> sin tool-calling no hay subagente posible
 *  - sano             (R13)
 *  - con vision si la tarea la pide (R4)
 *
 * R11 no filtra aqui: un modelo sin variantes de esfuerzo sigue siendo util
 * (se le asigna su variante maxima: nivel, `thinking` o default).
 */
function eligibleBase(
  candidates: ReadonlyArray<Candidate>,
  options: { requireVision: boolean },
): Candidate[] {
  return candidates.filter((candidate) => {
    if (!candidate.free) return false
    if (!candidate.tools) return false
    if (!usable(candidate)) return false
    if (options.requireVision && !candidate.vision) return false
    return true
  })
}

/**
 * Decide el modelo para una delegacion.
 *
 * Devuelve `leave` en todos los casos en que el router no debe intervenir.
 */
export function decideSubagent(
  input: SubagentInput,
  context: SelectionContext,
): SubagentChoice {
  // R1: el padre ya eligio un modelo. Su criterio manda...
  //
  // ...salvo que el modelo NO EXISTA. Un nombre inventado no es criterio, es un
  // error, y respetarlo mata la delegacion. Caso real: el padre pidio
  // un modelo free que ya no estaba en el catalogo, y el hijo
  // murio con "Model is not available" sin arrancar.
  //
  // Si el catalogo completo aun no esta disponible, no se puede validar: se
  // respeta al padre. Usar solo los free del pool haria pasar un pago pedido
  // por "inexistente" y lo sustituiria por un free.
  if (input.model !== undefined && input.model.trim().length > 0) {
    const asked = input.model.trim()
    const catalog = context.allModels ?? []
    const catalogKnown = catalog.length > 0
    // El input puede traer `provider/model#variant`; se valida el modelo base.
    const hash = asked.indexOf('#')
    const base = hash > 0 ? asked.slice(0, hash) : asked
    const exists = catalog.some((c) => `${c.providerID}/${c.modelID}` === base)

    if (!catalogKnown || exists) {
      return { kind: 'leave', reason: 'parent-pinned-model' }
    }

    // No existe: se sigue adelante como si no hubiera modelo. No se muta el
    // contexto (es readonly) ni el input original; el llamador registra el
    // `parent-model-missing` comparando contra el catalogo.
  }

  const roles = context.roles ?? DEFAULT_AGENT_ROLES
  const kind = classifyAgent(input.agent, roles)
  const requireVision = needsVision(input.agent, input.prompt, roles)

  // R5: agentes del sistema y agentes sin clasificar no se tocan.
  if (kind === 'system') return { kind: 'leave', reason: 'system-agent' }
  if (kind === 'unknown') return { kind: 'leave', reason: 'unknown-agent' }

  const pool = eligibleBase(context.candidates, { requireVision })

  // R4: si la tarea pide vision y no queda ningun modelo que vea, no se toca.
  // Sin esto, el hijo recibiria una imagen que no puede leer.
  if (requireVision && pool.length === 0) {
    return { kind: 'leave', reason: 'no-vision-candidate' }
  }

  // R6: agentes acotados (auditar, probar, automatizar, revisar).
  //
  // Correccion del usuario: con todo gratis, elegir el modelo de capacidad
  // MINIMA no ahorra nada y entrega el peor. El unico recurso que importa es la
  // ventana: no reservar 1M para un grep.
  //
  // Pero la banda DEPENDE DE LA TAREA (no es siempre < 1M):
  //
  //   trivial / research -> menos de 1M.        Un grep, un listado, una
  //                                              revision de una linea.
  //   implement          -> menos de 1M tambien.  Escritura acotada; si de
  //                                              verdad hiciera falta leer el
  //                                              repo entero seria `hard`.
  //   hard               -> sin tope.             Aqui si puede hacer falta 1M.
  //
  // Dentro de la banda se elige el MAS capaz: como nada cuesta, lo unico que
  // se gana eligiendo el mas debil es peor calidad.
  if (kind === 'bounded') {
    const category = context.taskCategory ?? 'research'
    const size = context.taskSize ?? fallbackSize(category)
    // La banda sigue al TAMANO. `large` no tiene techo (1M permitido).
    const band = size === 'large' ? Number.POSITIVE_INFINITY : BAND_BY_CATEGORY[size]
    const pool2 = pool.filter((c) => c.context >= MIN_CONTEXT_BOUNDED)

    // Se prefiere la banda; si no queda nada sano dentro, se relaja el techo en
    // vez de rendirse: es mejor un modelo grande que dejar el trabajo al padre.
    const inBand = pool2.filter((c) => c.context < band)
    const usablePool = inBand.length > 0 ? inBand : pool2
    const bandRelaxed = inBand.length === 0

    // R12: sin candidato valido se deja el padre. Nunca a pago.
    if (usablePool.length === 0) return { kind: 'leave', reason: 'pool-exhausted' }

    const chosen = bestBy(usablePool, context.speedBias ?? 'off', 'max')!
    if (!chosen) return { kind: 'leave', reason: 'pool-exhausted' }

    const parts = [
      'bounded',
      bandRelaxed ? 'band-relaxed' : Number.isFinite(band) ? `band<${Math.round(band / 1000)}k` : 'band-none',
      category,
      'best',
    ]
    if (requireVision) parts.push('vision')
    if (speedTag(context.speedBias)) parts.push(speedTag(context.speedBias)!.slice(1))

    return {
      kind: 'set',
      model: `${chosen.providerID}/${chosen.modelID}`,
      effort: chosen.maxVariant ?? chosen.maxEffort ?? 'default',
      reason: parts.join('-'),
    }
  }

  // R7: agentes que escriben o planifican.
  //
  // R8: inteligencia parecida o superior, con tolerancia SEGUN LA TAREA.
  // R9: contexto segun la tarea.
  //
  // Regla del usuario: no gastar un 1M en una tarea de una linea. El margen y
  // el contexto salen de la categoria; sin categoria se usa el perfil del
  // agente (elegido por el usuario: "caer al perfil del agente").
  const parent = context.parentCandidate
  // Sin el padre no hay con que comparar: se deja el suyo. Antes esto
  // devolvia `parent-unknown` y el agente se quedaba sin modelo util.
  if (!parent) return { kind: 'leave', reason: 'parent-unknown' }

  const category = context.taskCategory ?? fallbackCategory(input.agent)
  // El TAMANO decide la ventana; la DIFICULTAD decide el margen. Si el tamano
  // no se pudo estimar, se aproxima desde la categoria.
  const size = context.taskSize ?? fallbackSize(category)

  // Tareas menores: NO se comparan con el padre.
  //
  // Regla del usuario: "si son tareas menores se usan otros modelos, porque si
  // no, para tareas bajas se van a usar modelos muy altos". Comparar contra el
  // padre no sirve aqui: aunque se admita un margen amplio, la exclusion sigue
  // dejando fuera a los baratos. Lo que manda es el piso de contexto.
  if (category === 'trivial' || category === 'research') {
    const floor = WRITER_CONTEXT_BY_SIZE[size]
    const required = parent.context > 0 ? Math.min(parent.context, floor) : floor
    const cheap = pool.filter((c) => c.context >= required)
    if (cheap.length === 0) return { kind: 'leave', reason: 'no-writer-candidate' }

    const bias = context.speedBias ?? 'off'
    const chosen = bestBy(cheap, bias, 'min')!
    return {
      kind: 'set',
      model: `${chosen.providerID}/${chosen.modelID}`,
      effort: chosen.maxVariant ?? chosen.maxEffort ?? 'default',
      reason: `${requireVision ? 'writer-vision' : 'writer'}-${category}-${size}-cheapest${speedTag(bias)}`,
    }
  }

  const tolerance = WRITER_TOLERANCE_BY_CATEGORY[category]
  const minContext = WRITER_CONTEXT_BY_SIZE[size]

  // El TAMANO es un TECHO, no un piso.
  //
  // Antes solo se pedia `context >= minContext`, y como `bestBy(..., 'max')`
  // elige siempre el de mas ventana, el tamano no cambiaba nada: todo acababa
  // en 1M. El techo es lo que hace que una tarea `small` no se lleve un 1M.
  //
  // El techo deja un margen del 30%: un `small` (256K) admite hasta 333K, que
  // cubre los modelos de 262K sin abrir la puerta a los de 1M.
  const contextCeiling = Math.round(minContext * 1.3)

  const requiredContext = parent.context > 0 ? Math.min(parent.context, minContext) : minContext
  const inSize = (candidate: Candidate) =>
    candidate.context >= requiredContext &&
    (size === 'large' || candidate.context <= contextCeiling)

  // Se exige capacidad comparable EN LO POSIBLE.
  //
  // Si el tamano acota a modelos de 256-262K, ninguno tiene la capacidad del
  // padre (que suele ser un 1M de 107). Exigirla dejaria la rama vacia y el
  // escritor acabaria siempre en 1M, que es justo lo que se quiere evitar.
  //
  // Por eso se intenta primero con la tolerancia de la categoria; si no queda
  // nada, se relaja la capacidad (no el tamano) y se elige el mejor DENTRO de
  // la banda. El tamano manda; la capacidad es una preferencia.
  const eligibleStrict = pool.filter(
    (candidate) =>
      inSize(candidate) && candidate.capability >= parent.capability - tolerance,
  )

  const eligible =
    eligibleStrict.length > 0 ? eligibleStrict : pool.filter(inSize)

  // R12: si el pool no da nada valido, se queda el padre.
  if (eligible.length === 0) return { kind: 'leave', reason: 'no-writer-candidate' }

  const bias = context.speedBias ?? 'off'
  const chosen = bestBy(eligible, bias, 'max')
  if (!chosen) return { kind: 'leave', reason: 'no-writer-candidate' }

  return {
    kind: 'set',
    model: `${chosen.providerID}/${chosen.modelID}`,
    effort: chosen.maxVariant ?? chosen.maxEffort ?? 'default',
    reason: `${requireVision ? 'writer-vision' : 'writer'}-${category}-${size}${eligibleStrict.length === 0 ? '-relaxed' : ''}-best${speedTag(bias)}`,
  }
}

/** Etiqueta para el diario: solo aparece si la rapidez influyo. */
function speedTag(bias: SpeedBias | undefined): string {
  return bias && bias !== 'off' ? `+speed:${bias}` : ''
}

/**
 * Categoria por defecto cuando el clasificador y la heuristica no deciden.
 *
 * El usuario eligio "caer al perfil del agente". El perfil de un escritor es
 * trabajo de verdad, asi que se cae a `implement`: reproduce el comportamiento
 * anterior y nunca degrada una tarea grande en silencio. Solo los agentes de
 * contenido, donde una tarea corta es la norma, nacen en `research`.
 */
function fallbackCategory(_agent: string): TaskCategory {
  return 'implement'
}

/** Contexto minimo para un agente acotado. */
const MIN_CONTEXT_BOUNDED = 128_000

/**
 * Techo de ventana para un agente acotado, segun el TAMANO.
 *
 * Regla del usuario: "r6 si depende de la tarea". No reservar 1M para un grep,
 * pero si permitirlo cuando el trabajo lo pide.
 *
 *   small  -> 333K  (256K + margen: deja entrar los de 262K)
 *   medium -> 341K  (262K + margen)
 *   large  -> sin techo (1M permitido)
 */
const BAND_BY_CATEGORY: Record<TaskSize, number> = {
  small: 333_000,
  medium: 341_000,
  large: Number.POSITIVE_INFINITY,
}

/** Quita la variante `#v` de una etiqueta `provider/model#variant`. */
function stripVariant(model: string): string {
  const hash = model.indexOf('#')
  return hash > 0 ? model.slice(0, hash) : model
}

/** Marca el resultado de una delegacion para el breaker. */
export function recordOutcome(
  model: string,
  outcome: { status: 'completed' | 'error'; error?: unknown },
): void {
  const [providerID, ...rest] = stripVariant(model).split('/')
  const modelID = rest.join('/')
  if (!providerID || !modelID) return

  const candidate = { providerID, modelID }

  if (outcome.status === 'completed') {
    recordSuccess(candidate)
    return
  }

  let text: string
  try {
    text = JSON.stringify(outcome.error ?? '').toLowerCase()
  } catch {
    // Errores circulares o con bigint: basta con su representacion de texto.
    text = String(outcome.error ?? '').toLowerCase()
  }

  // Modelo retirado por el proveedor (HTTP 410 / end of life).
  //
  // Caso real: `The model '...' has reached its end of life on ... and is no
  // longer available.` con status 410 y type `provider.invalid-request`.
  // Antes caia en `broken` (2 fallos / 10 min): a los 10 minutos el modelo
  // volvia al pool y se elegia otra vez. No es un fallo transitorio.
  const status = (outcome.error as { status?: unknown } | undefined)?.status
  if (
    Number(status) === 410 ||
    /end[\s-]?of[\s-]?life|no longer (available|supported)|has been (retired|removed|decommissioned)|model.*\bdeprecated\b|\bdeprecated\b/.test(
      text,
    )
  ) {
    recordEol(candidate)
    return
  }

  // Distinguir la causa cambia la ventana de exclusion.
  //
  // `free usage limit reached` es el texto REAL que devuelve el proveedor
  // cuando se agota la cuota gratuita. El regex original no lo cubria (buscaba
  // `free.?limit`, que no aparece en esa frase) y el fallo se trataba como
  // `broken` (10 minutos) en vez de `exhausted` (1 hora). Medido en produccion.
  if (
    /429|quota|rate.?limit|free.?limit|free usage limit|usage.?\s?limit|\blimit reached\b|exhaust|insufficient|go-active|go-limit/i.test(
      text,
    )
  ) {
    recordExhausted(candidate)
    return
  }
  if (/timeout|timed out|trabad|abort/.test(text)) {
    recordStuck(candidate)
    return
  }
  recordBroken(candidate)
}

/**
 * Registra que un modelo se quedo sin contexto.
 *
 * Senal objetiva: `session.compaction.ended` con el modelo de la sesion.
 * Si un modelo compacto para una tarea, su ventana no bastaba: se sube el
 * minimo de contexto exigido a ese modelo para tareas del mismo tipo.
 *
 * Es el autoaprendizaje que el usuario pidio para la regla 2: no hace falta
 * adivinar el tamano de la tarea, el sistema lo descubre al quedarse corto.
 */
const contextFloor = new Map<string, number>()

/** Minimo de contexto aprendido para un modelo. */
export function learnedContextFloor(providerID: string, modelID: string): number {
  return contextFloor.get(`${providerID}/${modelID}`) ?? 0
}

export function recordCompaction(model: string, currentContext: number): number {
  const [providerID, ...rest] = stripVariant(model).split('/')
  const modelID = rest.join('/')
  if (!providerID || !modelID) return 0

  const id = `${providerID}/${modelID}`
  // El nuevo suelo: al menos el doble de lo que tenia, o 1M si es menos.
  const next = Math.max(contextFloor.get(id) ?? 0, Math.min(currentContext * 2, 2_000_000))
  contextFloor.set(id, next)
  return next
}

export { usable }
