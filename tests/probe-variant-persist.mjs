import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-variant')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })
const plugin = await import('../src/index.ts')
const hooks = {}
const switched = []
const catalog = [
  { providerID: 'freeco', modelID: 'free-max', cost: [{ input: 0, output: 0 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], status: 'active', enabled: true },
  { providerID: 'paid', modelID: 'model', cost: [{ input: 1, output: 1 }], limit: { context: 262144 }, capabilities: { tools: true, input: ['text'] }, variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }], status: 'active', enabled: true },
]
const sessions = {
  ses_child: { parentID: 'ses_parent', model: { providerID: 'freeco', id: 'free-max' } },
  ses_wf_child: { model: { providerID: 'freeco', id: 'free-max' }, metadata: { openchamber: { kind: 'workflow-agent', parentID: 'ses_parent' } } },
  ses_primary_free: { parentID: null, model: { providerID: 'freeco', id: 'free-max' } },
  ses_primary_paid: { parentID: null, model: { providerID: 'paid', id: 'model' } },
  ses_title_child: { parentID: 'ses_parent', model: { providerID: 'freeco', id: 'free-max' } },
}
const ctx = {
  options: { mode: 'apply', chain: [], journal: true },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: catalog }) },
  session: {
    hook: async (n, fn) => { hooks[n] = fn; return { dispose() {} } },
    get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? { parentID: null, model: { providerID: 'freeco', id: 'free-max' } } }),
    switchModel: async (payload) => { switched.push(payload) },
  },
  tool: { hook: async () => ({ dispose() {} }) },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}
const cleanup = await plugin.default.setup(ctx)
const resolve = hooks['experimental.model.resolve']
let ok = true
function check(label, cond, extra) { if (!cond) ok = false; console.log((cond ? 'OK  ' : 'FAIL') + ': ' + label + (extra ? ' · ' + extra : '')) }
async function run(sessionID, kind, model) {
  const ev = { sessionID, agent: 'general', kind: kind ?? 'primary', model: { ...model } }
  await resolve(ev)
  return ev
}
let ev = await run('ses_child', 'primary', { providerID: 'freeco', id: 'free-max' })
check('hijo -> variant max', ev.model.variant === 'max')
check('hijo -> switchModel persiste variant max', switched.some(s => s.sessionID === 'ses_child' && s.model?.variant === 'max'), JSON.stringify(switched.find(s => s.sessionID === 'ses_child')))
switched.length = 0
ev = await run('ses_wf_child', 'primary', { providerID: 'freeco', id: 'free-max' })
check('workflow-agent free -> variant max + persiste', ev.model.variant === 'max' && switched.some(s => s.sessionID === 'ses_wf_child' && s.model?.variant === 'max'))
switched.length = 0
ev = await run('ses_primary_free', 'primary', { providerID: 'freeco', id: 'free-max' })
check('primaria free -> variant max + persiste', ev.model.variant === 'max' && switched.some(s => s.sessionID === 'ses_primary_free' && s.model?.variant === 'max'))
switched.length = 0
ev = await run('ses_primary_paid', 'primary', { providerID: 'paid', id: 'model' })
check('primaria paga intacta (sin switch)', ev.model.variant === undefined && switched.length === 0)
ev = await run('ses_title_child', 'title', { providerID: 'freeco', id: 'free-max' })
check('title saltado', ev.model.variant === undefined)
if (typeof cleanup === 'function') cleanup()
process.exit(ok ? 0 : 1)
