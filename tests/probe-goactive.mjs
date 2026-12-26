import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-goactive')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })
const plugin = await import('../src/index.ts')
const pool = await import('../src/pool.ts')
const hooks = {}
const switched = []
const model = (over) => ({ cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text', 'image'] }, variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], status: 'active', enabled: true, ...over })
const catalog = [
  model({ providerID: 'paid', modelID: 'parent', cost: [{ input: 1, output: 1 }], limit: { context: 1_000_000 } }),
  model({ providerID: 'vendor-a', modelID: 'vision-model', variants: [{ id: 'none' }, { id: 'high' }] }),
  model({ providerID: 'vendor-b', modelID: 'bounded-model', capabilities: { tools: true, input: ['text'] }, limit: { context: 1_000_000 }, variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }] }),
  model({ providerID: 'freeco', modelID: 'vision-free', limit: { context: 1_000_000 } }),
  model({ providerID: 'vendor-a', modelID: 'toggle-model', limit: { context: 1_000_000 }, variants: [{ id: 'none' }, { id: 'thinking' }] }),
]
const sessions = { ses_parent: { parentID: null, model: { providerID: 'paid', id: 'parent' } }, ses_child: { parentID: 'ses_parent', model: { providerID: 'paid', id: 'parent' } } }
const ctx = {
  options: { mode: 'apply', chain: [], journal: true },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: catalog }) },
  session: {
    hook: async (n, fn) => { hooks[n] = fn; return { dispose() {} } },
    get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? sessions.ses_parent }),
    switchModel: async (p) => { switched.push(p) },
  },
  tool: { hook: async (n, fn) => { hooks['tool:' + n] = fn; return { dispose() {} } } },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}
const cleanup = await plugin.default.setup(ctx)
let ok = true
const check = (l, c, x) => { if (!c) ok = false; console.log((c ? 'OK  ' : 'FAIL') + ': ' + l + (x ? ' · ' + x : '')) }
const before = { tool: 'subagent', sessionID: 'ses_parent', input: { agent: 'general', prompt: 'Mira esta imagen foto.jpg, escribe TITULAR y VEREDICTO' } }
await hooks['tool:execute.before'](before)
check('delegacion inicial elige vision', before.input.model === 'vendor-a/vision-model', before.input.model)
const ev = {
  sessionID: 'ses_child', model: { providerID: 'vendor-a', id: 'vision-model' }, attempt: 2,
  error: { type: 'provider.go-active', message: 'Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going' },
  decision: { retry: false },
}
await hooks.retry(ev)
const sw = switched[switched.length - 1]
check('go-active rota al primer fallo (no espera 3)', sw?.model?.providerID === 'vendor-a' && sw?.model?.id === 'toggle-model', JSON.stringify(sw?.model))
check('go-active conserva variant thinking', sw?.model?.variant === 'thinking', JSON.stringify(sw?.model))
check('go-active fuerza retry', ev.decision?.retry === true && ev.decision?.delay === 0, JSON.stringify(ev.decision))
const rep = pool.healthReport().find((r) => r.model === 'vendor-a/vision-model')
check('go-active clasifica exhausted (1h), no eol', rep?.kind === 'exhausted', JSON.stringify(rep))
check('go-active excluye el modelo fallido', pool.usable({ providerID: 'vendor-a', modelID: 'vision-model' }) === false)
const journal = fs.readFileSync(stateRoot + '/opencode/effort-router/decisions.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const retryEntry = journal.filter((e) => e.kind === 'retry' && e.source === 'retry-never-ran').pop()
check('diario retry-never-ran con error provider.go-active', retryEntry?.source === 'retry-never-ran' && retryEntry?.error === 'provider.go-active', retryEntry?.source + ' / ' + retryEntry?.error)
const switchEntry = journal.filter((e) => e.kind === 'retry' && e.source === 'retry-switch').pop()
check('diario retry-switch a toggle-model', switchEntry?.model === 'vendor-a/toggle-model', switchEntry?.model)
if (typeof cleanup === 'function') cleanup()
process.exit(ok ? 0 : 1)

