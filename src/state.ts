/**
 * Directorio de estado local del plugin.
 *
 * `XDG_STATE_HOME` se normaliza a ruta absoluta; si es relativa se resuelve
 * contra el home del usuario. Nombres de archivo fijos en los llamadores.
 */
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export function stateDir(): string {
  const raw = process.env.XDG_STATE_HOME?.trim()
  const base = raw
    ? isAbsolute(raw)
      ? resolve(raw)
      : resolve(homedir(), raw)
    : join(homedir(), '.local', 'state')
  return join(base, 'opencode', 'effort-router')
}
