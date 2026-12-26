/** Limites de red comunes a los clasificadores. */

/** Tamano maximo de una respuesta JSON de clasificacion (64 KiB). */
export const MAX_JSON_BYTES = 64 * 1024

/**
 * Lee y parsea JSON con limite de bytes.
 *
 * Soporta respuestas reales de `fetch` (stream o `text`) y mocks de pruebas que
 * solo implementan `json()`. Lanza si el cuerpo supera el limite o no es JSON.
 */
export async function readJsonLimited(response: unknown, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  const res = response as {
    headers?: { get?: (name: string) => string | null }
    body?: { getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<unknown>; releaseLock?: () => void } }
    text?: () => Promise<string>
    json?: () => Promise<unknown>
  }

  const header = res.headers?.get?.('content-length')
  if (header !== null && header !== undefined) {
    const declared = Number(header)
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('response-too-large')
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel?.()
          } catch {
            // Cancelar es best-effort.
          }
          throw new Error('response-too-large')
        }
        chunks.push(value)
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {
        // Sin lock que liberar.
      }
    }
    const buffer = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      buffer.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder().decode(buffer))
  }

  if (typeof res.text === 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response-too-large')
    return JSON.parse(text)
  }

  if (typeof res.json === 'function') return res.json()
  throw new Error('response-unreadable')
}
