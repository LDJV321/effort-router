/**
 * Comando de diagnostico: `/effort-router`
 *
 * Sin esto, la unica forma de saber si el router aplico un nivel es leer el
 * diario a mano. El diario prueba la DECISION; esto prueba lo que la sesion
 * realmente tiene configurado, y detecta si el cambio no se aplico.
 *
 * Se registra como comando del servidor y responde con texto plano.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { JournalEntry } from './journal.ts'
import { breakerState } from './classifier.ts'
import { stateDir } from './state.ts'

function journalPath(): string {
  return join(stateDir(), 'decisions.jsonl')
}

/** Un valor de una linea: sin saltos ni caracteres de control. */
function oneLine(value: unknown): string {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f]/g, '').slice(0, 300)
}

function stampOf(at: unknown): string {
  const text = typeof at === 'string' ? at : ''
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(text) ? text.slice(11, 19) : oneLine(text).slice(0, 19)
}

/** Ultimas decisiones de una sesion concreta. */
export function recentFor(sessionID: string, limit = 5): JournalEntry[] {
  try {
    const content = readFileSync(journalPath(), 'utf8')
    const lines = content.trimEnd().split('\n').filter(Boolean)
    const matches: JournalEntry[] = []
    for (let index = lines.length - 1; index >= 0 && matches.length < limit; index -= 1) {
      try {
        const entry = JSON.parse(lines[index]!) as JournalEntry
        if (entry.sessionID === sessionID) matches.push(entry)
      } catch {
        // linea corrupta: se ignora
      }
    }
    return matches
  } catch {
    return []
  }
}

type ModelRefLike = {
  providerID?: string
  id?: string
  modelID?: string
  variant?: string
}

function label(model: ModelRefLike | undefined): string {
  if (!model) return 'desconocido'
  const id = model.id ?? model.modelID ?? '?'
  return `${model.providerID ?? '?'}/${id}${model.variant ? `#${model.variant}` : ''}`
}

/**
 * Construye el informe. `sessionModel` es lo que la sesion tiene AHORA,
 * leido del servidor, no lo que el router creia.
 */
export function buildReport(
  sessionID: string,
  sessionModel: ModelRefLike | undefined,
): string {
  const entries = recentFor(sessionID, 5)

  if (entries.length === 0) {
    return [
      'effort-router: sin decisiones para esta sesion.',
      `modelo actual: ${label(sessionModel)}`,
      'Si esperabas actividad, el clasificador no se ejecuto (kind title/compaction o modelo sin variantes).',
    ].join('\n')
  }

  const last = entries[0]!
  const lines = [
    'effort-router',
    '',
    `modelo en la sesion : ${oneLine(label(sessionModel))}`,
    `ultima decision     : ${oneLine(last.source)} -> ${oneLine(last.effort)}`,
    `nivel previo        : ${oneLine(last.previous ?? '(ninguno)')}`,
    `modelo de la decision: ${oneLine(last.model)}`,
    `motivo              : ${oneLine(last.why ?? '(sin motivo)')}`,
    `latencia            : ${last.ms !== undefined ? `${oneLine(last.ms)} ms` : '(sin dato)'}`,
    `modo                : ${oneLine(last.mode)}`,
    '',
    'historial (mas reciente primero):',
  ]

  for (const entry of entries) {
    const stamp = stampOf(entry.at)
    lines.push(
      `  ${stamp}  ${oneLine(entry.source).padEnd(6)} ${oneLine(entry.effort ?? '-').padEnd(6)} prev=${oneLine(entry.previous ?? '-')}  ${oneLine(entry.why ?? '')}`,
    )
  }

  // Estado de los circuit breakers: si un clasificador esta descartado, aqui
  // se ve y se sabe cuanto falta para reintentarlo.
  const states = breakerState()
  if (states.length > 0) {
    lines.push('', 'clasificadores:')
    for (const state of states) {
      const status = state.open
        ? `ABIERTO (reintento en ${Math.ceil(state.retryInMs / 1000)} s)`
        : `ok (${state.failures} fallos)`
      lines.push(`  ${state.id.padEnd(6)} ${status}`)
    }
  }

  // Aviso de desajuste entre lo decidido y lo que la sesion tiene.
  //
  // Antes este bloque usaba `current` y `expected`, que no existen: cualquier
  // llamada a `/effort-router` en una sesion con historial lanzaba
  // `ReferenceError: current is not defined`.
  //
  // El desajuste real: el router aplica el nivel a la PETICION
  // (`options.reasoningEffort`), no al `variant` que el selector muestra. Asi
  // que el selector conserva el modelo y su variante, y eso es normal; solo se
  // avisa cuando la ultima decision fue de tipo `pool` (el router cambio de
  // modelo) y el modelo de la sesion ya no coincide.
  if (last.source === 'pool' && sessionModel) {
    const current = label(sessionModel)
    if (last.model !== current) {
      lines.push(
        '',
        `AVISO: el router decidio "${last.model}" pero la sesion tiene "${current}".`,
        'El nivel se aplica a la peticion; el modelo de la sesion puede seguir siendo otro.',
      )
    }
  }

  return lines.join('\n')
}
