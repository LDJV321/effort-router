/**
 * Configuracion del effort-router.
 *
 * Todo es opcional: sin archivo se usan estos valores.
 * Se lee de effort-router.config.json junto al plugin.
 */

export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Orden canonico, verificado contra el esquema de OpenCode 2.4.2. */
export const EFFORT_ORDER: readonly Effort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/**
 * Cuanto contexto se envia a los clasificadores.
 *
 * Regla del usuario: "necesita darle mas contexto".
 *
 * Medido: el MISMO mensaje ambiguo («y eso?») clasifica `trivial` sin contexto y
 * `hard` con el contexto de una migracion a hexagonal. El contexto es lo que
 * distingue una pregunta trivial de una decision de arquitectura.
 *
 * Vive aqui, y no en index.ts, para que classifier.ts lo use sin crear una
 * dependencia circular (index importa classifier).
 *
 * Los limites caben en la ventana del clasificador local:
 *
 *   8 turnos x 700 chars = ~5.600
 *   mensaje actual       = ~3.000
 *   prompt de las rutas  =   ~600
 *   ------------------------------
 *   total                ~9.200 chars (~2.300 tokens)
 */
export const HISTORY_LIMITS = {
  turns: 8,
  charsPerTurn: 700,
  requestChars: 3000,
} as const

export type AgentRolesConfig = {
  /** Agentes que escriben/planifican (se enrutan por capacidad y tamano). */
  writers: string[]
  /** Agentes acotados (auditar, revisar, probar). */
  bounded: string[]
  /** Agentes que trabajan con imagenes (fuerzan vision). */
  visual: string[]
}

export type RouterConfig = {
  /** Clasificacion de agentes por rol; configurable, sin nombres personales por defecto. */
  agents: AgentRolesConfig
  /** Interruptor maestro. Si es false, el plugin no toca nada. */
  enabled: boolean
  /** 'shadow' solo registra lo que habria hecho; 'apply' lo aplica. */
  mode: 'shadow' | 'apply'
  /** Cadena de clasificadores. Se usa la primera que responda. `jev` es remoto: opt-in. */
  chain: Array<'jev' | 'local'>
  jev: {
    url: string
    model: string
    timeoutMs: number
  }
  local: {
    url: string
    model: string
    timeoutMs: number
    /** Precalentar el modelo al arrancar para evitar la carga en frio. */
    warmOnStart: boolean
    /**
     * Cuanto se queda el clasificador en la VRAM tras usarlo (`keep_alive`).
     *
     * No es un proceso: es memoria de GPU reservada. El modelo ocupa ~1.2 GB
     * de los 8 GB de la GPU de 8 GB.
     *
     *   '10m' (defecto) -> cubre una sesion seguida y libera sola.
     *   '0'             -> libera al instante; paga ~2.3 s por clasificacion.
     *   '24h'           -> deja 1.2 GB ocupados todo el dia.
     *
     * Si se necesita liberar recursos, '0' o cerrar el clasificador local.
     */
    keepAlive: string
  }
  /**
   * Techo de esfuerzo que el router puede aplicar por si mismo.
   * `max` queda reservado a un retry, y ni siquiera aqui se sube sin permiso.
   */
  ceiling: Effort
  /** Si es false, nunca sube por encima del esfuerzo que ya traia la request. */
  allowRaise: boolean
  /**
   * Cuanto pesa la rapidez del modelo al elegir.
   *
   * Criterio MAS DEBIL y opcional (peticion del usuario): "que no sea un
   * criterio fuerte, pero si el usuario tiene prisa usarlo; si no, dejarlo como
   * ultimo criterio poco importante".
   *
   *  - 'off'    -> se ignora. Es el valor por defecto.
   *  - 'soft'   -> solo desempata entre modelos casi iguales.
   *  - 'strong' -> pesa cuando hay prisa, sin superar a la capacidad.
   *
   * Se puede cambiar por config (`options.speedBias`) o por el comando
   * `/effort-router-rapido`.
   */
  speedBias: 'off' | 'soft' | 'strong'
  /**
   * Rotar el modelo de la PRIMARIA cuando falla y va a reintentar.
   *
   * Solo afecta a modelos que el router eligio. Si el usuario fijo su modelo a
   * mano, no se toca. `false` lo desactiva.
   */
  retrySwitch: boolean
  /**
   * Intentos que se le dan a un modelo que SI corrio antes de rotar.
   *
   * Un error de proveedor que impide arrancar (cuota, auth, red) no espera:
   * rota al primer fallo. Un fallo durante la generacion (timeout, error
   * interno) si tiene margen, hasta este numero.
   */
  maxAttempts: number
  /**
   * Dentro de una misma sesion, el razonamiento no baja.
   *
   * Evita que el clasificador degrade un trabajo ya empezado: un subagente que
   * arranco en `high` no puede caer a `low` porque el clasificador local cambie
   * de opinion en el turno siguiente. `allowRaise: false` sigue mandando.
   */
  sessionFloor: boolean
  /**
   * Un subagente va SIEMPRE al maximo de razonamiento de su modelo.
   *
   * No se clasifica su tarea ni se aplica aprendizaje: nace en el maximo y ahi
   * se queda. El hijo trabaja sin supervision continua, y quedarse corto de
   * razonamiento cuesta repetir el trabajo entero.
   */
  childMaxEffort: boolean
  /**
   * Si el modelo de la PRIMARIA es gratis, va al maximo que acepte.
   *
   * Peticion del usuario: "todo max en free". No cuesta nada, asi que no hay
   * razon para ahorrar razonamiento. Se resuelve antes que la clasificacion.
   */
  freeMax: boolean
  /** Perfiles por agente: base cuando el clasificador falla. */
  agentBase: Record<string, Effort>
  /** Base para agentes no listados. */
  defaultBase: Effort
  /** Clasificar tambien title/compaction (normalmente ya vienen con esfuerzo bajo). */
  classifyAuxiliary: boolean
  /** Escritura de decisiones. false = solo consola. */
  journal: boolean
}

export const DEFAULT_CONFIG: RouterConfig = {
  enabled: true,
  agents: {
    writers: ['general'],
    bounded: ['explore'],
    visual: [],
  },
  // 'apply' aplica el nivel decidido; 'shadow' solo lo registra.
  mode: 'apply',
  // Por defecto solo clasificador local: el mensaje y el historial no salen
  // de la maquina. El clasificador remoto (`jev`) se activa explicitamente en
  // `options.chain`, p. ej. ["local", "jev"].
  chain: ['local'],
  jev: {
    url: 'https://opencode.ai/zen/v1/systemone',
    model: 'jev-1.13-free',
    timeoutMs: 4000,
  },
  local: {
    url: 'http://127.0.0.1:11434/api/generate',
    // Modelo local configurable para clasificar la tarea.
    model: 'hf.co/katanemo/Arch-Router-1.5B.gguf:latest',
    timeoutMs: 15000,
    warmOnStart: true,
    // 10m: el modelo se queda en VRAM entre clasificaciones (~83 ms) y se
    // libera solo si el usuario para. Ver RouterConfig.local.keepAlive.
    keepAlive: '10m',
  },
  ceiling: 'high',
  allowRaise: false,
  // La rapidez no pesa salvo que se pida. Ver RouterConfig.speedBias.
  speedBias: 'off',
  // Recuperar la sesion primaria rotando modelo en el reintento.
  retrySwitch: true,
  // Intentos antes de rotar cuando el modelo si llego a correr. Coincide con
  // el numero de reintentos que OpenCode hace por defecto.
  maxAttempts: 3,
  // Dentro de una sesion el razonamiento no baja. Ver RouterConfig.sessionFloor.
  sessionFloor: true,
  // Un subagente va siempre al maximo de su modelo. Ver childMaxEffort.
  childMaxEffort: true,
  // Primaria free -> maximo. Ver freeMax.
  freeMax: true,
  agentBase: {
    plan: 'high',
    build: 'medium',
    general: 'medium',
    explore: 'low',
    title: 'none',
    compaction: 'low',
    summary: 'low',
  },
  defaultBase: 'medium',
  classifyAuxiliary: false,
  journal: true,
}

/** Perfil del agente cuando la clasificacion no esta disponible. */
export function baseFor(config: RouterConfig, agent: string): Effort {
  const key = agent.toLowerCase()
  if (config.agentBase[key]) return config.agentBase[key]
  return config.defaultBase
}


export function rank(effort: Effort): number {
  return EFFORT_ORDER.indexOf(effort)
}

export function clamp(
  wanted: Effort,
  ceiling: Effort,
): Effort {
  return rank(wanted) > rank(ceiling) ? ceiling : wanted
}

/**
 * Ajusta el esfuerzo pedido a los niveles que el modelo realmente acepta.
 *
 * Verificado: OpenCode busca la variante en `model.variants` y lanza
 * VariantUnavailableError si no existe. Un nivel inventado rompe la sesion.
 * Devuelve undefined cuando el modelo no razona: en ese caso no se envia nada.
 */
export function clampToModel(
  wanted: Effort,
  variants: readonly string[] | undefined,
): Effort | undefined {
  if (!variants || variants.length === 0) return undefined

  const has = (e: string) => variants.includes(e)

  if (has(wanted)) return wanted

  // El mas cercano permitido, prefiriendo bajar antes que subir.
  const wantedRank = rank(wanted)
  let bestDown: Effort | undefined
  let bestUp: Effort | undefined

  for (const level of EFFORT_ORDER) {
    if (!has(level)) continue
    if (rank(level) <= wantedRank) bestDown = level
    if (rank(level) > wantedRank && bestUp === undefined) bestUp = level
  }

  return bestDown ?? bestUp
}

/**
 * Ajusta un SUELO a los niveles que el modelo acepta, redondeando HACIA ARRIBA.
 *
 * `clampToModel` prefiere bajar: correcto para un TECHO (no pasarse). Pero un
 * suelo significa "esta tarea necesita al menos esto"; redondearlo hacia abajo
 * lo anula.
 *
 * Caso real medido: el usuario corrige y el suelo queda en `medium`, pero
 * Algunos modelos solo exponen `low/high/max`. Con `clampToModel` el suelo
 * se convertia en `low` y el aprendizaje no tenia ningun efecto. Aqui pasa a
 * `high`, que es lo que el modelo si acepta y lo que la correccion pedia.
 *
 * Devuelve undefined solo si el modelo no expone ninguna variante.
 */
export function clampFloorToModel(
  wanted: Effort,
  variants: readonly string[] | undefined,
): Effort | undefined {
  if (!variants || variants.length === 0) return undefined

  const has = (e: string) => variants.includes(e)
  if (has(wanted)) return wanted

  // El mas cercano POR ENCIMA; si no hay, el mas alto disponible.
  const wantedRank = rank(wanted)
  let bestUp: Effort | undefined
  let highest: Effort | undefined

  for (const level of EFFORT_ORDER) {
    if (!has(level)) continue
    if (rank(level) >= wantedRank && bestUp === undefined) bestUp = level
    if (highest === undefined || rank(level) > rank(highest)) highest = level
  }

  return bestUp ?? highest
}

/**
 * El nivel maximo de razonamiento que el modelo acepta de verdad.
 *
 * No se adivina por el nombre: se lee de sus variantes. Un modelo con
 * `low/high/max` da `max`; uno con `none/thinking` no tiene niveles de esfuerzo
 * y devuelve undefined.
 */
export function maxEffortOfModel(variants: readonly string[] | undefined): Effort | undefined {
  if (!variants || variants.length === 0) return undefined

  let best: Effort | undefined
  for (const id of variants) {
    const level = id as Effort
    if (rank(level) < 0) continue
    if (level === 'none') continue
    if (best === undefined || rank(level) > rank(best)) best = level
  }
  return best
}

export function isEffortVariant(value: string | undefined): value is Effort {
  return value !== undefined && value !== 'none' && rank(value as Effort) >= 0
}

/**
 * Variante maxima de razonamiento que expone el modelo.
 *
 * - Modelos con niveles (`low`, `high`, `max`...): el nivel mas alto.
 * - Modelos con toggle (`none` / `thinking`): `thinking` (el modo que piensa).
 * - Modelos sin variantes: undefined (se usa la variante por defecto).
 */
export function topReasoningVariantOfModel(
  variants: readonly string[] | undefined,
): { variant: string; effort: Effort | undefined } | undefined {
  if (!variants || variants.length === 0) return undefined
  const effort = maxEffortOfModel(variants)
  if (effort) return { variant: effort, effort }
  if (variants.some((id) => id.toLowerCase() === 'thinking')) {
    return { variant: 'thinking', effort: undefined }
  }
  return undefined
}
