/**
 * Categoria de una tarea delegada.
 *
 * El router de subagentes necesita saber si la tarea es menor (una revision de
 * una linea, listar dependencias) o grande (un refactor, una migracion). Sin
 * eso, cualquier escritor se lleva el modelo mas capaz del pool, que es justo
 * lo que el usuario quiere evitar.
 *
 * Cadena (en orden, la primera que responde manda):
 *   1. Heuristica local  -> gratis y sin latencia; solo decide lo OBVIO.
 *   2. Jev               -> el clasificador de OpenChamber, si tiene cuota.
 *   3. Ollama (Arch)     -> local, 289-1084 ms en caliente.
 *   4. Sin categoria     -> el llamador cae al perfil del agente.
 *
 * El circuit breaker de `classifier.ts` ya silencia a Jev cuando acumula
 * fallos (3 fallos, 5 minutos de cooldown), asi que cuando la cuota se agota
 * se deja de intentar durante ese rato y se usa Ollama.
 */

import type { ClassifyInput } from './classifier.ts'
import { classify } from './classifier.ts'
import type { RouterConfig } from './config.ts'
import type { TaskCategory, TaskSize } from './subagent.ts'

export type { TaskSize }

/**
 * TAMANO de la tarea: eje DISTINTO de la dificultad.
 *
 * Definido en `subagent.ts` (tipo compartido) y reexportado aqui, donde vive la
 * logica que lo estima.
 */

/** Señales de tarea GRANDE: abarca mucho, aunque sea facil. */
const LARGE_HINTS =
  /\b(todo el|entero|completo|todos los|todas las|multi.?archivo|varios archivos|varios modulos|en todo el repo|por todo el proyecto|de extremo a extremo|end to end|refactor|migra|migracion|reescribe|redise|arquitectura)\b/i

/** Señales de tarea PEQUEÑA: toca poco, aunque sea dificil. */
const SMALL_SCOPE_HINTS =
  /\b(una linea|en una linea|un archivo|este archivo|esta funcion|este metodo|este campo|un parametro|un typo|una coma|renombra|renombrar|cambia el nombre|numero de lineas|cuantas lineas|cuantos archivos|dime si|existe|contiene)\b/i

/** Numero de pasos explicitos ("1. ... 2. ... 3. ..."). */
function stepCount(text: string): number {
  const matches = text.match(/(?:^|\n)\s*\d+[.)]\s+/g)
  return matches ? matches.length : 0
}

/**
 * Estima el tamano con señales del propio prompt.
 *
 * No hay forma perfecta de saberlo antes de leer el codigo; esto usa las
 * señales mas fiables: cuantos pasos pide, si nombra un alcance amplio, y
 * cuanto texto trae.
 */
export function heuristicSize(prompt: string): TaskSize | undefined {
  const text = prompt.trim()
  if (text.length === 0) return undefined

  const steps = stepCount(text)

  // Alcance pequeno declarado manda sobre casi todo.
  if (SMALL_SCOPE_HINTS.test(text) && steps <= 1 && text.length <= 400) return 'small'

  // Alcance amplio declarado.
  if (LARGE_HINTS.test(text)) return 'large'

  // Muchos pasos = trabajo amplio.
  if (steps >= 4) return 'large'
  if (steps >= 2) return 'medium'

  // Texto muy largo suele ser un encargo grande.
  if (text.length >= 1200) return 'large'
  if (text.length >= 400) return 'medium'

  // Corto y sin señales: se deja al clasificador.
  return undefined
}

/**
 * Señales de una tarea menor.
 *
 * Se exige que el prompt sea corto Y que no pida trabajo de varios pasos: con
 * una sola señal no basta, porque "revisa por que falla el test" es corto y es
 * un problema de depuracion abierta.
 */
const SMALL_HINTS =
  /\b(dime|di\b|lista|enumera|cuenta|cuantos|cuantas|que es|resume|resumen|una linea|en una linea|explica brevemente|confirma|verifica si existe|nombre de)\b/i

/** Señales de tarea grande: manda sobre las de tarea menor. */
const BIG_HINTS =
  /\b(refactor|refactoriza|migra|migracion|redise|dise[nñ]a|arquitectura|implementa|crea|construye|desarrolla|reescribe|optimiza el rendimiento|de extremo a extremo|end to end|multi.?archivo|varios archivos|todo el modulo)\b/i

/** Longitud a partir de la cual se deja de considerar "menor". */
const SMALL_MAX_CHARS = 160

/**
 * Heuristica: solo devuelve categoria cuando esta SEGURA.
 *
 * Devuelve undefined cuando duda, para que decida el clasificador de verdad.
 * Nunca devuelve `hard`: eso exige juicio y lo deja al clasificador.
 */
export function heuristicCategory(prompt: string): TaskCategory | undefined {
  const text = prompt.trim()
  if (text.length === 0) return undefined

  // Una señal de trabajo grande descarta "menor" aunque diga "dime".
  if (BIG_HINTS.test(text)) return undefined

  if (text.length <= SMALL_MAX_CHARS && SMALL_HINTS.test(text)) return 'research'
  return undefined
}

/**
 * Categoria de la tarea, consultando la cadena completa.
 *
 * Nunca lanza: si todo falla devuelve undefined y el llamador usa el perfil.
 */
export async function resolveCategory(
  config: RouterConfig,
  input: { readonly agent: string; readonly prompt: string },
): Promise<{ category: TaskCategory | undefined; source: string; ms: number }> {
  const started = Date.now()

  const quick = heuristicCategory(input.prompt)
  if (quick) return { category: quick, source: 'heuristic', ms: Date.now() - started }

  const classifyInput: ClassifyInput = {
    agent: input.agent,
    kind: 'subagent',
    request: input.prompt,
    history: [],
  }

  try {
    const { classification } = await classify(config, classifyInput)
    if (classification) {
      return {
        category: classification.category as TaskCategory | undefined,
        source: classification.source,
        ms: Date.now() - started,
      }
    }
  } catch {
    // La cadena no debe romper una delegacion. Se cae al perfil.
  }

  return { category: undefined, source: 'none', ms: Date.now() - started }
}
