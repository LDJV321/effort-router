import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-fixes')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

const candidatesMod = await import('../src/candidates.ts')
const pool = await import('../src/pool.ts')
const plugin = await import('../src/index.ts')

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
  } else {
    console.log('OK  :', msg)
  }
}

// ---------- 1. filtro del catalogo ----------
const rawCatalog = {
  data: [
    { providerID: 'p', modelID: 'activo', cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'high' }], status: 'active', enabled: true },
    { providerID: 'p', modelID: 'deprecado', cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'high' }], status: 'deprecated', enabled: true },
    { providerID: 'p', modelID: 'apagado', cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'high' }], status: 'active', enabled: false },
    { providerID: 'p', modelID: 'beta', cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text', 'image'] }, variants: [{ id: 'high' }, { id: 'max' }], status: 'beta', enabled: true },
    { providerID: 'p', modelID: 'pagado', cost: [{ input: 1, output: 1 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'high' }], status: 'active', enabled: true },
  ],
}
const filtered = await candidatesMod.loadCandidates(async () => rawCatalog, { force: true })
const filteredIds = filtered.map((c) => `${c.providerID}/${c.modelID}`).sort()
assert(JSON.stringify(filteredIds) === JSON.stringify(['p/activo', 'p/beta']), `filtro status/enabled/beta: ${filteredIds.join(', ')}`)
candidatesMod.invalidateCandidates()

// ---------- catalogo para la integracion ----------
const model = (over) => ({
  cost: [{ input: 0, output: 0 }],
  limit: { context: 262144 },
  capabilities: { tools: true, input: ['text', 'image'] },
  variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }],
  status: 'active',
  enabled: true,
  ...over,
})
const catalog = [
  model({ providerID: 'paid', modelID: 'parent', cost: [{ input: 1, output: 1 }], limit: { context: 1_000_000 } }),
  model({ providerID: 'vendor-a', modelID: 'vision-model', variants: [{ id: 'none' }, { id: 'high' }] }),
  model({ providerID: 'vendor-b', modelID: 'bounded-model', capabilities: { tools: true, input: ['text'] }, limit: { context: 1_000_000 }, variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }] }),
  model({ providerID: 'freeco', modelID: 'vision-free', limit: { context: 1_000_000 } }),
  // model sin niveles de esfuerzo (variants none/thinking): ahora SI es reemplazo,
  // con su variante maxima `thinking`.
  model({ providerID: 'vendor-a', modelID: 'toggle-model', limit: { context: 1_000_000 }, variants: [{ id: 'none' }, { id: 'thinking' }] }),
]

const hooks = {}
const switched = []
const sessions = {
  ses_parent: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
  ses_child: { parentID: 'ses_parent', model: { providerID: 'paid', id: 'parent' } },
  ses_wf_child: {
    model: { providerID: 'freeco', id: 'vision-free' },
    metadata: { openchamber: { kind: 'workflow-agent', parentID: 'ses_parent' } },
  },
}
const ctx = {
  options: { mode: 'apply', chain: [], journal: true },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: catalog }) },
  session: {
    hook: async (name, fn) => {
      hooks[name] = fn
      return { dispose() {} }
    },
    get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? { parentID: null, model: { providerID: 'paid', id: 'parent' } } }),
    switchModel: async (payload) => {
      switched.push(payload)
    },
  },
  tool: {
    hook: async (name, fn) => {
      hooks[`tool:${name}`] = fn
      return { dispose() {} }
    },
  },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}

const timer = setTimeout(() => {
  console.log('COLGADO')
  process.exit(1)
}, 20000)
const cleanup = await plugin.default.setup(ctx)
clearTimeout(timer)
assert(typeof hooks.context === 'function' && typeof hooks.retry === 'function', 'hooks registrados: context, retry')

// ---------- 2. execute.before elige vision-model (writer con vision) ----------
const beforeEvent = {
  tool: 'subagent',
  sessionID: 'ses_parent',
  input: { agent: 'general', prompt: 'Mira esta imagen foto.jpg, escribe TITULAR y VEREDICTO' },
}
await hooks['tool:execute.before'](beforeEvent)
assert(beforeEvent.input.model === 'vendor-a/vision-model', `delegacion elige modelo con vision: ${beforeEvent.input.model}`)

// ---------- 3. retry por EOL: vision se conserva y se fuerza el reintento ----------
const retryEvent = {
  sessionID: 'ses_child',
  model: { providerID: 'vendor-a', id: 'vision-model' },
  attempt: 1,
  error: {
    type: 'provider.invalid-request',
    status: 410,
    message: "The model 'vendor/model-retired' has reached its end of life on 2026-12-15T09:00:00Z and is no longer available.",
  },
  decision: { retry: false },
}
await hooks.retry(retryEvent)
const lastSwitch = switched[switched.length - 1]
assert(lastSwitch?.model?.providerID === 'vendor-a' && lastSwitch?.model?.id === 'toggle-model', `retry conserva vision y elige free con variante maxima (toggle-model): ${JSON.stringify(lastSwitch?.model)}`)
assert(lastSwitch?.model?.variant === 'thinking', `retry persiste variant thinking en switchModel: ${JSON.stringify(lastSwitch?.model)}`)
assert(retryEvent.decision?.retry === true && retryEvent.decision?.delay === 0, `retry fuerza decision: ${JSON.stringify(retryEvent.decision)}`)

const failedRef = { providerID: 'vendor-a', modelID: 'vision-model' }
assert(pool.usable(failedRef) === false, 'modelo EOL excluido inmediatamente')
assert(pool.usable(failedRef, Date.now() + 11 * 60_000) === false, 'modelo EOL sigue excluido a los 11 min')
pool.recordSuccess(failedRef)
assert(pool.usable(failedRef) === false, 'recordSuccess no limpia el estado EOL')

// tool-after completed (spawn) no debe limpiar el EOL
await hooks['tool:execute.after']({
  tool: 'subagent',
  sessionID: 'ses_parent',
  input: { agent: 'general', model: 'vendor-a/vision-model' },
  status: 'completed',
})
assert(pool.usable(failedRef) === false, 'tool-after completed no limpia el estado EOL')

// ---------- 4. workflow-agent con padre en metadata recibe child-max ----------
const childEvent = {
  sessionID: 'ses_wf_child',
  agent: 'build',
  kind: 'primary',
  model: { providerID: 'freeco', id: 'vision-free', variant: 'default' },
  options: {},
  messages: [{ role: 'user', content: 'hola' }],
}
await hooks.context(childEvent)
assert(childEvent.options.reasoningEffort === 'max', `workflow-agent free (parent en metadata) recibe child-max: ${childEvent.options.reasoningEffort}`)

// ---------- 5. diario ----------
const journalFile = path.join(stateRoot, 'opencode', 'effort-router', 'decisions.jsonl')
const entries = fs.existsSync(journalFile)
  ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []
const retryEntry = entries.find((e) => e.kind === 'retry' && e.source === 'retry-never-ran')
assert(retryEntry?.errorDetail?.includes('end of life'), `diario guarda detalle del EOL: ${retryEntry?.errorDetail}`)
const switchEntry = entries.find((e) => e.kind === 'retry' && e.source === 'retry-switch')
assert(switchEntry?.model === 'vendor-a/toggle-model' && String(switchEntry?.why).includes('vision'), `diario retry-switch: ${switchEntry?.model} - ${switchEntry?.why}`)
const childEntry = entries.find((e) => e.sessionID === 'ses_wf_child')
assert(childEntry?.source === 'child-max' && childEntry?.why === 'parent=ses_parent', `diario workflow child-max: ${childEntry?.source} · ${childEntry?.why}`)

if (typeof cleanup === 'function') cleanup()
process.exit(process.exitCode ?? 0)
