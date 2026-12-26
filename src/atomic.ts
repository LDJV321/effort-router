/**
 * Escritura atomica de archivos de estado.
 *
 * Escribe en un temporal unico, hace fsync y reemplaza el destino. En Windows
 * el reemplazo puede fallar si antivirus u otro proceso tiene el archivo
 * abierto; en ese caso se copia el temporal sobre el destino y se limpia.
 */
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'

let sequence = 0

export function atomicWriteFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${sequence += 1}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w')
    writeSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    try {
      renameSync(tmp, file)
    } catch (error) {
      const code = (error as { code?: string } | undefined)?.code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EEXIST') throw error
      copyFileSync(tmp, file)
      rmSync(tmp, { force: true })
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ya cerrado o fd invalido.
      }
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      // Limpieza best-effort.
    }
  }
}
