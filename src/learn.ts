/**
 * Autoaprendizaje por correccion del usuario, con decaimiento.
 *
 * Idea: cuando el usuario corrige ("no", "mal", "otra vez", "no funciona"),
 * el esfuerzo que se aplico no basto. Se sube un paso para ese agente.
 * Si el usuario deja de corregir, el contador baja, para que un mal dia
 * no encarezca el sistema para siempre.
 *
 * Estado en JSON, escritura atomica. Sin SQLite: el runtime es Node.
 *
 * Claves separadas:
 *  - `overrides[provider/model/agent]`  -> nivel minimo, lo aplica el router
 *  - `variantBySession[sessionID]`      -> que variante se envio realmente,
 *                                          para que el pie del mensaje lo muestre
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFile } from './atomic.ts'
import type { Effort } from './config.ts'
import { EFFORT_ORDER } from './config.ts'
import { stateDir } from './state.ts'

export type LearnState = {
  /** Escalones sobre el nivel base, por combinacion. Sube con correccion. */
  overrides: Record<string, number>
  /** Turnos limpios seguidos por combinacion, para el decaimiento. */
  cleanTurns: Record<string, number>
  /** Que variante se envio en cada sesion, para el pie del mensaje. */
  variantBySession: Record<string, string>
  /** Ultimo texto del usuario por sesion, para detectar la correccion. */
  lastPrompt: Record<string, string>
}

const EMPTY: LearnState = {
  overrides: {},
  cleanTurns: {},
  variantBySession: {},
  lastPrompt: {},
}

/**
 * Version del esquema de claves.
 *
 * La v1 usaba `provider/modelo#agente`. La v2 usa `agente#naturaleza`, para que
 * la rotacion de modelo no borre lo aprendido. Al cargar un estado v1 se
 * descarta lo de `overrides` y `cleanTurns`: las claves viejas no encajan con
 * las nuevas y arrastrarlas seria peor que empezar de cero. Lo que si se
 * conserva son los mapas por sesion, que no dependen de la clave.
 */
const SCHEMA = 2

/**
 * Techo del contador, como escalon sobre el nivel base.
 *
 * El contador NO es un indice de EFFORT_ORDER: es un numero de escalones que
 * se suman al nivel base. Indice 0 de EFFORT_ORDER es "none", que no es un
 * nivel de razonamiento sino su ausencia; usarlo como base hacia que la
 * primera correccion aplicara "minimal", que el modelo puede ni aceptar.
 */
const MAX_STEPS = 3

/** Niveles de razonamiento reales, sin "none": el contador sube por aqui. */
const LADDER: readonly Effort[] = ['low', 'medium', 'high', 'xhigh']

function levelForSteps(steps: number): Effort {
  const index = Math.min(Math.max(steps, 0), LADDER.length - 1)
  return LADDER[index]!
}

function statePath(): string {
  return join(stateDir(), 'learn.json')
}

function finiteNumberRecord(input: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
  }
  return out
}

function stringRecord(input: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

let cache: LearnState | undefined

export function load(): LearnState {
  if (cache) return cache
  try {
    if (existsSync(statePath())) {
      const parsed = JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<LearnState> & {
        schema?: number
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid-state')

      // Estado v1 (claves con modelo): se conservan los mapas por sesion y se
      // descarta el aprendizaje, que no se puede remapear con fiabilidad.
      const v2 = (parsed.schema ?? 1) >= SCHEMA

      cache = {
        overrides: v2 ? finiteNumberRecord(parsed.overrides) : {},
        cleanTurns: v2 ? finiteNumberRecord(parsed.cleanTurns) : {},
        variantBySession: stringRecord(parsed.variantBySession),
        lastPrompt: stringRecord(parsed.lastPrompt),
      }
      return cache
    }
  } catch {
    // Estado corrupto: se empieza limpio en vez de romper.
  }
  cache = structuredClone(EMPTY)
  return cache
}

export function save(): void {
  if (!cache) return
  try {
    atomicWriteFile(statePath(), JSON.stringify({ schema: SCHEMA, ...cache }, null, 2))
  } catch (error) {
    console.log(`[effort-router] learn save failed: ${String(error)}`)
  }
}

/**
 * Clave de aprendizaje.
 *
 * NO incluye el modelo, a proposito. El router rota de modelo entre free
 * distintos para la misma tarea; si la clave llevara el modelo, una correccion
 * aprendida con un modelo no se aplicaria cuando el router pasa a otro, y el
 * aprendizaje se perderia en cada rotacion.
 *
 * La clave es `agente#naturaleza`, que es lo que de verdad determina cuanto
 * razonamiento necesita el trabajo:
 *
 *   build#primary   -> sesion primaria de build
 *   agente-acotado#bounded
 *   agente-escritor#writer
 *
 * El modelo se sigue registrando en el diario, para auditar; solo no forma
 * parte de la clave de aprendizaje.
 */
export function key(agent: string, kind: string): string {
  return `${agent.toLowerCase()}#${kind}`
}

/**
 * Detecta si el mensaje parece una correccion del anterior.
 *
 * Heuristico pero ya no tan conservador: la correccion real casi nunca dice
 * "no" ni "mal". Dice "no era eso", "mejor asi", "faltó X", o directamente
 * repite el pedido con un matiz distinto. El regex original solo cubria las
 * negaciones literales y dejaba pasar la mayoria.
 *
 * Medido con correcciones reales: la version anterior detectaba 1 de cada 3.
 *
 * Sigue prefiriendo el falso negativo al falso positivo: una correccion
 * perdida solo cuesta una senal; una detectada por error sube el coste.
 */
export function isCorrection(text: string): boolean {
  const value = text.trim().toLowerCase()
  if (value.length === 0) return false

  // El regex corre sobre texto normalizado sin acentos: "faltó" llega como
  // "falto". Comparar con la forma acentuada hacia que la señal mas comun se
  // perdiera.
  const flat = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')

  // Muy corto y negativo: "no", "mal", "nop".
  if (/^(no|nop|nel|mal|incorrecto|equivocado|nada)[.!?]*$/.test(flat)) return true

  const patterns = [
    // Negacion directa de lo hecho.
    /\bno (funciona|sirve|es correcto|esta bien|hiciste|lo hiciste)/,
    /\b(esta|esto|eso) (mal|incorrecto|equivocado)\b/,
    /\b(otra vez|de nuevo|intentalo de nuevo|hazlo otra vez|vuelve a hacerlo)/,
    /\b(no lo|no me) (entendiste|hiciste|captaste)\b/,
    /\bsigue (fallando|sin funcionar|mal)\b/,
    /\bte (equivocaste|confundiste|fallo)\b/,
    /\beso no (es|era|lo que)\b/,
    /\bno es (eso|lo que|correcto)\b/,

    // Las que faltaban: correccion sin negacion explicita.
    /\bno era (eso|asi|lo que)\b/,
    /\b(mejor|hazlo|haz|hacerlo) (asi|de esta forma|de otra forma)\b/,
    /\b(falto|te falto|se te olvido|olvidaste|olvido)\b/,
    /\b(no lo tomes|no lo hagas) (asi)\b/,
    /\b(cambia|corrige|arregla|rehaz|repeti|repite) (eso|esto|el|la|lo)\b/,
    /\bno (es|era) (lo que pedi|lo que queria|lo que necesito)\b/,
    /\b(incorrecto|erroneo)\b/,
    /\b(mal hecho|mal planteado|mal enfocado)\b/,
    /\b(revisa|mira) (otra vez|de nuevo|bien)\b/,
  ]
  return patterns.some((pattern) => pattern.test(flat))
}

/**
 * Normaliza un prompt para compararlo con otro.
 *
 * Minusculas, sin acentos, sin puntuacion, espacios colapsados. Dos pedidos
 * "iguales" escritos con distinto formato deben parecerlo.
 */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Palabras vacias que no aportan al comparar dos pedidos. */
const STOPWORDS = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al',
  'a', 'en', 'con', 'por', 'para', 'que', 'y', 'o', 'es', 'son', 'se', 'lo',
  'le', 'me', 'te', 'mi', 'tu', 'su', 'esto', 'eso', 'esta', 'este', 'como',
  'mas', 'muy', 'ya', 'no', 'si', 'pero', 'hay', 'haz', 'hacer', 'quiero',
  'necesito', 'puedes', 'podrias', 'porfa', 'favor',
])

function tokens(text: string): string[] {
  return normalize(text)
    .split(' ')
    .filter((word) => word.length > 1 && !STOPWORDS.has(word))
}

/**
 * ¿El usuario repitio el mismo pedido?
 *
 * Es la correccion IMPLICITA: si vuelve a pedir lo mismo, lo anterior no salio
 * bien. No hace falta entender la intencion, basta con medir el parecido.
 *
 * Dos condiciones para no dispararse con mensajes cortos o genericos:
 *  - los dos textos tienen que tener cuerpo (>= 3 palabras utiles)
 *  - el solapamiento de palabras tiene que ser alto (>= 0.72)
 */
export function isRepeat(previous: string | undefined, current: string): boolean {
  if (!previous || previous.trim().length === 0) return false
  if (current.trim().length === 0) return false

  const a = new Set(tokens(previous))
  const b = new Set(tokens(current))
  if (a.size < 3 || b.size < 3) return false

  let shared = 0
  for (const word of b) if (a.has(word)) shared += 1

  const union = a.size + b.size - shared
  if (union === 0) return false

  return shared / union >= 0.72
}

/** Sube un escalon el nivel minimo para esa clave. */
export function bump(k: string): Effort {
  const state = load()
  const current = state.overrides[k] ?? 0
  const next = Math.min(current + 1, MAX_STEPS)
  state.overrides[k] = next
  // Una correccion reinicia la cuenta de turnos limpios.
  delete state.cleanTurns[k]
  save()
  return levelForSteps(next)
}

/**
 * Baja un escalon solo tras varios turnos limpios seguidos.
 *
 * Antes bajaba al primer mensaje sin correccion, asi que una correccion se
 * borraba con el siguiente mensaje y el aprendizaje no servia de nada.
 */
const CLEAN_TURNS_BEFORE_DECAY = 3

export function decay(k: string): void {
  const state = load()
  const current = state.overrides[k]
  if (current === undefined || current <= 0) return

  const clean = (state.cleanTurns[k] ?? 0) + 1
  if (clean < CLEAN_TURNS_BEFORE_DECAY) {
    state.cleanTurns[k] = clean
    save()
    return
  }

  // Umbral alcanzado: baja un escalon y reinicia la cuenta.
  delete state.cleanTurns[k]
  state.overrides[k] = current - 1
  save()
}

/** Nivel minimo actual para la clave, si lo hay. */
export function floorFor(k: string): Effort | undefined {
  const state = load()
  const step = state.overrides[k]
  if (step === undefined || step <= 0) return undefined
  return levelForSteps(step)
}

/** Recuerda que variante se envio en la sesion (para el pie del mensaje). */
export function rememberVariant(sessionID: string, variant: string): void {
  const state = load()
  if (state.variantBySession[sessionID] === variant) return
  state.variantBySession[sessionID] = variant
  capRecord(state.variantBySession)
  save()
}

export function variantFor(sessionID: string): string | undefined {
  return load().variantBySession[sessionID]
}

export function rememberPrompt(sessionID: string, prompt: string): void {
  const state = load()
  state.lastPrompt[sessionID] = prompt.slice(0, 2000)
  capRecord(state.lastPrompt)
  save()
}

/** Ultimo prompt del usuario en la sesion, para detectar repeticiones. */
export function lastPromptFor(sessionID: string): string | undefined {
  return load().lastPrompt[sessionID]
}

export function forgetSession(sessionID: string): void {
  const state = load()
  delete state.variantBySession[sessionID]
  delete state.lastPrompt[sessionID]
  save()
}

/** Cota simple de mapas por sesion para que el estado no crezca sin limite. */
const MAX_SESSION_ENTRIES = 500

function capRecord(record: Record<string, unknown>): void {
  const keys = Object.keys(record)
  if (keys.length <= MAX_SESSION_ENTRIES) return
  for (const key of keys.slice(0, keys.length - MAX_SESSION_ENTRIES)) delete record[key]
}

/** Solo para pruebas y para el comando de diagnostico. */
export function snapshot(): LearnState {
  return structuredClone(load())
}
