/**
 * Diario de decisiones.
 *
 * JSONL con escritura atomica (append). Sin SQLite: el runtime es Node, no hay
 * bun:sqlite, y no se justifica un bind nativo para docenas de lineas.
 *
 * Nota de compatibilidad: Node ejecuta este TypeScript quitando los tipos, no
 * compilandolo. Por eso no se usan parametros de constructor ni enums.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDir } from './state.ts'

export type JournalEntry = {
  /** ISO 8601 */
  at: string
  sessionID: string
  agent: string
  kind: string
  /** 'jev' | 'local' | 'static' | 'cache' | 'none' */
  source: string
  /** Nivel decidido, ya acotado al modelo. */
  effort: string | null
  /** Lo que el modelo ya traia antes de tocar nada. */
  previous: string | null
  model: string
  /** Variantes que el modelo acepta, para auditar el clamp. */
  variants?: readonly string[]
  why?: string
  ms?: number
  /** 'shadow' si solo se registro, 'apply' si se aplico. */
  mode: string
  error?: string
  /** Mensaje del error (recortado), para auditar sin perder el nombre del modelo. */
  errorDetail?: string
  /** Naturaleza de la tarea delegada: bounded | writer | system | unknown. */
  taskKind?: string
  /** Categoria de la tarea: trivial | research | implement | hard. */
  taskCategory?: string
  /** Tamano de la tarea: small | medium | large. Decide la ventana. */
  taskSize?: string
  /** Quien decidio la categoria: heuristic | jev | local | none. */
  categorySource?: string
  /** Si la rapidez influyo: off | soft | strong. */
  speedBias?: string
  /** La tarea pedia vision (agente visual o imagen en el prompt). */
  needsVision?: boolean
  /** El modelo elegido acepta tool-calling. */
  tools?: boolean
  /** El modelo elegido acepta imagenes de entrada. */
  vision?: boolean
  /** Contexto del modelo elegido, en tokens. */
  contextTokens?: number
  /** Capacidad del elegido frente a la del padre, para auditar la regla R8. */
  capability?: { chosen: number; parent: number }
}

export class Journal {
  private readonly file: string
  private readonly enabled: boolean
  private dirReady = false

  constructor(enabled: boolean) {
    this.enabled = enabled
    this.file = join(stateDir(), 'decisions.jsonl')
  }

  get path(): string {
    return this.file
  }

  write(entry: JournalEntry): void {
    const line = `${JSON.stringify(entry)}\n`

    if (!this.enabled) {
      console.log(`[effort-router] ${line.trim()}`)
      return
    }

    try {
      if (!this.dirReady) {
        mkdirSync(stateDir(), { recursive: true })
        this.dirReady = true
      }
      appendFileSync(this.file, line, 'utf8')
    } catch (error) {
      // No se registra el cuerpo de la entrada: puede contener mensajes de
      // error o metadatos de sesion que no deben duplicarse en consola.
      console.log(`[effort-router] journal failed: ${String(error)}`)
    }
  }

  /** Rota el archivo si supera el limite. Best-effort, una vez al arrancar. */
  rotateIfLarge(maxBytes = 5_000_000): void {
    try {
      if (!existsSync(this.file)) return
      if (statSync(this.file).size < maxBytes) return

      // Leer por lineas desde el final seria mas eficiente, pero el archivo
      // esta acotado por `maxBytes` (5 MB por defecto) y la operacion corre
      // una sola vez al arrancar.
      const content = readFileSync(this.file, 'utf8')
      const lines = content.trimEnd().split('\n')
      const keep = lines.slice(-2000).join('\n')

      const backup = `${this.file}.1`
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, `${keep}\n`, 'utf8')
      try {
        // En Windows rename falla si el destino existe; se limpia primero.
        rmSync(backup, { force: true })
        renameSync(tmp, backup)
      } catch {
        copyFileSync(tmp, backup)
        rmSync(tmp, { force: true })
      }
      writeFileSync(this.file, '', 'utf8')
    } catch (error) {
      console.log(`[effort-router] journal rotate failed: ${String(error)}`)
    }
  }
}
