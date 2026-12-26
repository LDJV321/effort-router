/**
 * Puente al catalogo de modelos.
 *
 * `event.model` en el hook `context` es un Model.Ref
 * ({ providerID, id, variant? }), NO el Model.Info con sus variantes.
 * Para acotar el nivel hay que consultar el catalogo.
 *
 * Forma real verificada contra OpenCode 2.4.2:
 *   ctx.model.list() -> { location, data: Model.Info[] }
 *   Model.Info = { providerID, modelID, variants: [{ id, settings }], ... }
 *   variants[].settings.reasoningEffort es el valor que se envia al proveedor.
 *
 * Ojo: el modelo puede llamarse `id` o `modelID`. Se aceptan ambos.
 */

export type ModelVariants = {
  readonly variants: readonly string[] | undefined
  readonly source: 'catalog' | 'none' | 'error'
}

type VariantCache = Map<string, ModelVariants>

/** El endpoint devuelve la coleccion envuelta; se aceptan ambas formas. */
function unwrap(response: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(response)) return response
  const wrapper = response as { data?: unknown } | undefined
  if (wrapper && Array.isArray(wrapper.data)) return wrapper.data
  return []
}

function toVariantIds(candidate: unknown): readonly string[] | undefined {
  const model = candidate as
    | {
        variants?: ReadonlyArray<{ id?: string } | string>
        reasoning_options?: ReadonlyArray<{ type?: string; values?: readonly string[] }>
      }
    | undefined

  const ids: string[] = []

  if (Array.isArray(model?.variants)) {
    for (const variant of model.variants) {
      if (typeof variant === 'string' && variant) ids.push(variant)
      else if (variant && typeof variant === 'object' && variant.id) ids.push(variant.id)
    }
  }

  if (ids.length === 0 && Array.isArray(model?.reasoning_options)) {
    for (const option of model.reasoning_options) {
      if (option?.type === 'effort' && Array.isArray(option.values)) {
        for (const value of option.values) {
          if (typeof value === 'string' && value) ids.push(value)
        }
      }
    }
  }

  return ids.length > 0 ? ids : undefined
}

export async function resolveVariants(
  list: () => Promise<unknown>,
  providerID: string,
  modelID: string,
  cache: VariantCache,
  onDebug?: (payload: unknown) => void,
): Promise<ModelVariants> {
  const key = `${providerID}/${modelID}`
  const cached = cache.get(key)
  if (cached) return cached

  try {
    const models = unwrap(await list())
    const found = models.find((entry) => {
      const model = entry as { providerID?: string; id?: string; modelID?: string } | undefined
      if (!model) return false
      const id = model.id ?? model.modelID
      return model.providerID === providerID && id === modelID
    })

    const variants = toVariantIds(found)
    if (onDebug) {
      onDebug({
        key,
        catalogSize: models.length,
        found: Boolean(found),
        variants: variants ?? null,
      })
    }

    if (variants) {
      const result: ModelVariants = { variants, source: 'catalog' }
      cache.set(key, result)
      return result
    }

    return { variants: undefined, source: 'none' }
  } catch (error) {
    if (onDebug) onDebug({ key, error: String(error) })
    return { variants: undefined, source: 'error' }
  }
}
