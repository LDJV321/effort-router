/**
 * Puente al clasificador local.
 * Clasificador local configurable con rutas definidas por el plugin.
 *
 * Formato del modelo (verificado): espera las rutas como JSON dentro de
 * <routes></routes> y la conversacion como JSON dentro de
 * <conversation></conversation>, y responde {"route": "name"}.
 */

import type { RouterConfig } from './config.ts'
import { HISTORY_LIMITS } from './config.ts'
import { readJsonLimited } from './http.ts'

/** Perfil local: modelo, formato y precalentamiento. */
export type LocalProfile = {
  readonly model: string
  readonly url: string
  readonly timeoutMs: number
  /**
   * Cuanto se queda el modelo en la VRAM despues de usarlo.
   *
   * `keep_alive` de Ollama. No es un proceso: es memoria de GPU reservada.
   *
   * Medido en pruebas locales (GPU de 8 GB):
   *   modelo en VRAM ->  83 ms por clasificacion
   *   modelo descargado -> 2300 ms (se recarga entero)
   *
   * Ojo con el entorno: si `OLLAMA_KEEP_ALIVE=0` esta definido en las variables
   * de usuario, sin este campo el modelo se descarga tras CADA peticion. Por
   * eso se manda siempre, de forma explicita.
   *
   * 10m es el equilibrio: cubre una sesion de trabajo seguida (clasificaciones
   * cada pocos minutos) y libera la GPU sola si el usuario deja de trabajar o
   * se pone a jugar. 1.2 GB de los 8 de la tarjeta.
   */
  readonly keepAlive: string
}

export const DEFAULT_LOCAL: LocalProfile = {
  model: 'hf.co/katanemo/Arch-Router-1.5B.gguf:latest',
  url: 'http://127.0.0.1:11434/api/generate',
  timeoutMs: 8000,
  keepAlive: '10m',
}

type Sentence = { role: string; text: string }

/** Rutas alineadas con las cuatro categorias de OpenChamber. */
const ROUTES = [
  {
    name: 'trivial',
    description:
      'Trivial, mechanical, or purely factual work: rename a symbol, fix a typo, reformat, add a comment, answer a short factual question about a known file, run one obvious command and report the output. Not for anything requiring design judgement or multi-file reasoning.',
  },
  {
    name: 'research',
    description:
      'Read and explain existing code or behaviour without changing it: explain how a module works, find where something is implemented, summarise what a change does. Not for requests that ask for edits or a plan.',
  },
  {
    name: 'implement',
    description:
      'Ordinary engineering with a clear, bounded shape: implement a well-specified function, endpoint, or component; write or fix tests for existing behaviour; a localised bug fix where the cause is already understood. Not for open-ended architecture, subtle concurrency, or unknown-cause debugging.',
  },
  {
    name: 'hard',
    description:
      'Hard reasoning, ambiguity, planning, or high blast radius: debug a failure whose cause is unknown, plan or design a change across several modules, security, auth, concurrency, data-migration, or money-handling logic. Not for work a competent mid-level engineer would finish without thinking hard.',
  },
] as const

const TASK = `You are a helpful assistant designed to find the best suited route.
You are provided with route description within <routes></routes> XML tags:
<routes>
${JSON.stringify(ROUTES)}
</routes>

<conversation>

{CONV}

</conversation>
`

const FORMAT = `
Your task is to decide which route is best suit with user intent on the conversation in <conversation></conversation> XML tags.  Follow the instruction:
1. If the latest intent from user is irrelevant or user intent is full filled, response with other route {"route": "other"}.
2. You must analyze the route descriptions and find the best match route for user latest intent. 
3. You only response the name of the route that best matches the user's request, use the exact name in the <routes></routes>.

Based on your analysis, provide your response in the following JSON formats if you decide to match any route:
{"route": "route_name"} 
`

/**
 * Extrae la ruta del texto. El modelo a veces usa comillas simples o envuelve
 * la respuesta; se aceptan todas las formas y se descarta lo demas.
 *
 * Caso especial: el modelo a veces copia el PLACEHOLDER del ejemplo del prompt
 * (`{"route": "route_name"}`) cuando la peticion no encaja en ninguna ruta. Eso
 * no es una ruta: se traduce a `other`, que es lo que el modelo quiso decir.
 */
export function parseRoute(raw: string): string | undefined {
  if (!raw) return undefined

  const json = raw.match(/\{[^}]*route["']?\s*:\s*["']([a-z_]+)["']/i)
  if (json) return normalizeRoute(json[1]!)

  const loose = raw.match(/route["']?\s*:\s*["']?([a-z_]+)/i)
  if (loose) return normalizeRoute(loose[1]!)

  const lower = raw.toLowerCase()
  for (const route of ROUTES) {
    if (lower.includes(route.name)) return route.name
  }

  return undefined
}

/**
 * Normaliza la etiqueta que devolvio el modelo.
 *
 * `route_name` es el placeholder del ejemplo del prompt: el modelo lo copia
 * cuando no encuentra encaje. Significa `other`.
 */
function normalizeRoute(value: string): string {
  const id = value.toLowerCase()
  if (id === 'route_name' || id === 'route' || id === 'none' || id === 'null') return 'other'
  return id
}

type PostFailure = 'timeout' | 'http-error' | 'network' | 'unparseable'

type PostResult =
  | { ok: true; text: string; ms: number }
  | { ok: false; reason: PostFailure; detail?: string }

async function post(
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<PostResult> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    })
    if (!response.ok) {
      return { ok: false, reason: 'http-error', detail: `HTTP ${response.status}` }
    }
    let payload: { response?: unknown }
    try {
      payload = (await readJsonLimited(response)) as { response?: unknown }
    } catch (error) {
      return { ok: false, reason: 'unparseable', detail: String(error).slice(0, 120) }
    }
    if (typeof payload.response !== 'string') {
      return { ok: false, reason: 'unparseable', detail: 'missing-response-field' }
    }
    return { ok: true, text: payload.response.trim(), ms: Date.now() - started }
  } catch (error) {
    const aborted = (error as { name?: string } | undefined)?.name === 'AbortError'
    return aborted
      ? { ok: false, reason: 'timeout', detail: `${timeoutMs}ms` }
      : { ok: false, reason: 'network', detail: String(error).slice(0, 120) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Clasifica con el modelo local.
 *
 * Devuelve undefined si el modelo no esta cargado, expira o responde algo
 * irreconocible. El llamador cae al perfil del agente.
 */
export type LocalResult =
  | { ok: true; route: string; why: string; ms: number }
  | { ok: false; reason: PostFailure; detail?: string }

export async function askLocal(
  profile: LocalProfile,
  input: {
    readonly request: string
    readonly history: ReadonlyArray<Sentence>
  },
): Promise<LocalResult> {
  // Mismos limites que el clasificador remoto: 8 turnos x 700 chars.
  //
  // Antes el clasificador local recibia solo 3 turnos de 400 chars, siendo el
  // clasificador que mas lo necesita (es el unico que responde casi siempre).
  // Medido: «y eso?» da `trivial` sin contexto y `hard` con el.
  const conversation = [
    ...input.history.slice(-HISTORY_LIMITS.turns).map((turn) => ({
      role: turn.role,
      content: turn.text.slice(0, HISTORY_LIMITS.charsPerTurn),
    })),
    { role: 'user', content: input.request.slice(0, HISTORY_LIMITS.requestChars) },
  ]

  const prompt = `${TASK.replace('{CONV}', JSON.stringify(conversation))}${FORMAT}`

  const result = await post(
    profile.url,
    {
      model: profile.model,
      prompt,
      stream: false,
      think: false,
      options: { temperature: 0, num_predict: 40 },
      // Se envia SIEMPRE, de forma explicita.
      //
      // En entornos con `OLLAMA_KEEP_ALIVE=0` definido en variables de usuario,
      // sin este campo el modelo se descarga tras cada peticion y cada
      // clasificacion paga la recarga entera (2300 ms medidos, frente a 83 ms
      // con el modelo en VRAM).
      keep_alive: profile.keepAlive,
    },
    profile.timeoutMs,
  )

  if (!result.ok) return result

  const route = parseRoute(result.text)
  if (!route) return { ok: false, reason: 'unparseable', detail: `route-unrecognized:${result.text.slice(0, 40)}` }

  // `other` es una respuesta VALIDA: el clasificador dice "esto no encaja en
  // ninguna ruta" (un saludo, un agradecimiento, una pregunta fuera de alcance).
  //
  // Antes se descartaba aqui con `route === 'other'`, devolvia `undefined`, y el
  // llamador lo interpretaba como "Ollama no responde". Tres saludos abrian el
  // breaker de `local` y dejaban Ollama excluido 5 minutos estando perfecto.
  //
  // Se devuelve como ruta valida; `classifier.ts` la mapea a un nivel bajo.
  return { ok: true, route, why: `local=${route}`, ms: result.ms }
}

/**
 * Comprueba si el modelo ya esta cargado en Ollama.
 *
 * `/api/ps` lista los modelos en memoria. Si ya esta, no hay nada que hacer:
 * calentar de nuevo solo gasta tiempo y GPU.
 */
async function isLoaded(model: string, baseUrl: string): Promise<boolean> {
  try {
    const root = baseUrl.replace(/\/api\/generate$/, '')
    const response = await fetch(`${root}/api/ps`, {
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    })
    if (!response.ok) return false
    const payload = (await response.json()) as { models?: Array<{ name?: string }> }
    const name = model.replace(/:latest$/, '')
    return (payload.models ?? []).some(
      (entry) => entry.name !== undefined && entry.name.replace(/:latest$/, '') === name,
    )
  } catch {
    return false
  }
}

/** Promesa compartida: una sola carga en vuelo por modelo dentro del proceso. */
const warming = new Map<string, Promise<boolean>>()

/** Margen antes de la expiracion en el que se refresca el modelo. */
const REFRESH_BEFORE_MS = 5 * 60_000

/**
 * Garantiza que el modelo esta cargado Y que no esta a punto de expirar.
 *
 * Sin el refresco, el modelo se descargaba por inactividad y la siguiente
 * clasificacion pagaba la recarga en frio, fallando con `local-unavailable`.
 */
export function ensureWarm(model: string, url: string, keepAlive = '10m'): Promise<boolean> {
  const key = `${url}::${model}`
  const existing = warming.get(key)
  if (existing) return existing

  const task = (async () => {
    const state = await loadedState(model, url)
    // Cargado y con margen suficiente: no se toca.
    if (state === 'fresh') return true
    return warm(model, url, keepAlive)
  })()
    .catch(() => false)
    .finally(() => {
      warming.delete(key)
    })

  warming.set(key, task)
  return task
}

/**
 * Estado del modelo en memoria: ausente, a punto de expirar, o con margen.
 */
async function loadedState(model: string, baseUrl: string): Promise<'missing' | 'expiring' | 'fresh'> {
  try {
    const root = baseUrl.replace(/\/api\/generate$/, '')
    const response = await fetch(`${root}/api/ps`, { signal: AbortSignal.timeout(3000), redirect: 'error' })
    if (!response.ok) return 'missing'

    const payload = (await response.json()) as {
      models?: Array<{ name?: string; expires_at?: string }>
    }
    const name = model.replace(/:latest$/, '')
    const entry = (payload.models ?? []).find(
      (m) => m.name !== undefined && m.name.replace(/:latest$/, '') === name,
    )
    if (!entry) return 'missing'

    // Sin fecha de expiracion se asume fresca: no se puede calcular el margen.
    if (!entry.expires_at) return 'fresh'
    const expiresAt = Date.parse(entry.expires_at)
    if (!Number.isFinite(expiresAt)) return 'fresh'

    return expiresAt - Date.now() > REFRESH_BEFORE_MS ? 'fresh' : 'expiring'
  } catch {
    return 'missing'
  }
}

/**
 * Carga el modelo en memoria para que la primera clasificacion no pague los
 * 130-170 s de carga en frio.
 *
 * Best-effort: si falla, no importa.
 */
export async function warm(model: string, url: string, keepAlive = '10m'): Promise<boolean> {
  const controller = new AbortController()
  // La carga en frio medida es de 138-174 s; se deja margen.
  const timer = setTimeout(() => controller.abort(), 300_000)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: 'ok',
        stream: false,
        think: false,
        options: { num_predict: 1 },
        // Mismo `keep_alive` que la clasificacion: si aqui fuera mas largo que
        // alli, el modelo se quedaria ocupando VRAM cuando el usuario cree que
        // ya se libero.
        keep_alive: keepAlive,
      }),
      signal: controller.signal,
      redirect: 'error',
    })
    // No interesa el cuerpo del warmup; se descarta para no retener memoria.
    try {
      await response.body?.cancel?.()
    } catch {
      // Best-effort.
    }
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
