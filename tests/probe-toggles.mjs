import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-toggles')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })
const plugin = await import('../src/index.ts')
const cands = await import('../src/candidates.ts')
let ok = true
const check = (l, c, x) => { if (!c) ok = false; console.log((c ? 'OK  ' : 'FAIL') + ': ' + l + (x !== undefined ? ' · ' + x : '')) }
const variants = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }]
const mk = (providerID, modelID, paid) => ({ providerID, modelID, cost: paid ? [{ input: 1, output: 1 }] : [{ input: 0, output: 0 }], limit: { context: 1_000_000 }, capabilities: { tools: true, input: ['text'] }, variants, status: 'active', enabled: true })
const catalog = [mk('paid', 'parent', true), mk('freeco', 'free-a', false)]
const sessions = {
  ses_parent_paid: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
  ses_child_free: { parentID: 'ses_parent_paid', model: { providerID: 'freeco', id: 'free-a' } },
  ses_child_paid: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_primary_free: { parentID: null, model: { providerID: 'freeco', id: 'free-a' } },
  ses_primary_paid: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
}
async function setupCase(options) {
  const hooks = {}; const switched = []
  const ctx = {
    options: { mode: 'apply', chain: [], journal: true, ...options },
    location: { directory: os.tmpdir() },
    model: { list: async () => ({ data: catalog }) },
    session: {
      hook: async (n, fn) => { hooks[n] = fn; return { dispose() {} } },
      get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? sessions.ses_parent_paid }),
      switchModel: async (p) => { switched.push(p) },
    },
    tool: { hook: async (n, fn) => { hooks['tool:' + n] = fn; return { dispose() {} } } },
    command: { transform: async () => ({ dispose() {} }) },
    event: { subscribe: () => ({}) },
  }
  const cleanup = await plugin.default.setup(ctx)
  return { hooks, switched, cleanup }
}
const lastJ = (sid) => fs.readFileSync(stateRoot + '/opencode/effort-router/decisions.jsonl', 'utf8').trim().split('\n').map(JSON.parse).filter((e) => e.sessionID === sid).pop()
async function ctxEv(hooks, sid, model) {
  const ev = { sessionID: sid, agent: 'general', kind: 'primary', model: { ...model, variant: 'default' }, options: {}, messages: [{ role: 'user', content: 'TRIVIAL algo' }] }
  await hooks.context(ev); return ev
}
async function resEv(hooks, sid, model) {
  const ev = { sessionID: sid, agent: 'general', kind: 'primary', model: { ...model } }
  await hooks['experimental.model.resolve'](ev); return ev
}

// Caso 1: childMaxEffort=false, freeMax=true -> free sigue max (por freeMax), pago clasifica
let c = await setupCase({ childMaxEffort: false, freeMax: true })
let ev = await ctxEv(c.hooks, 'ses_child_free', { providerID: 'freeco', id: 'free-a' })
check('childMaxEffort=false/freeMax=true: hijo free -> max (free-max)', ev.options.reasoningEffort === 'max' && lastJ('ses_child_free').source === 'free-max', `${ev.options.reasoningEffort}/${lastJ('ses_child_free').source}`)
c.switched.length = 0
let rev = await resEv(c.hooks, 'ses_child_free', { providerID: 'freeco', id: 'free-a' })
check('childMaxEffort=false/freeMax=true: model.resolve hijo free -> max + persiste', rev.model.variant === 'max' && c.switched.some((s) => s.model?.variant === 'max'))
ev = await ctxEv(c.hooks, 'ses_child_paid', { providerID: 'paid', id: 'parent' })
check('childMaxEffort=false/freeMax=true: hijo pago -> clasificador (medium)', ev.options.reasoningEffort === 'medium' && lastJ('ses_child_paid').source === 'static', `${ev.options.reasoningEffort}/${lastJ('ses_child_paid').source}`)
ev = await ctxEv(c.hooks, 'ses_primary_free', { providerID: 'freeco', id: 'free-a' })
check('childMaxEffort=false/freeMax=true: primaria free -> max', ev.options.reasoningEffort === 'max')
ev = await ctxEv(c.hooks, 'ses_primary_paid', { providerID: 'paid', id: 'parent' })
check('childMaxEffort=false/freeMax=true: primaria pago -> clasificador (medium)', ev.options.reasoningEffort === 'medium' && lastJ('ses_primary_paid').source === 'static', ev.options.reasoningEffort)
if (typeof c.cleanup === 'function') c.cleanup()
cands.invalidateCandidates()

// Caso 2: childMaxEffort=true (default), freeMax=false -> hijo free max (child-max), primaria free clasifica
c = await setupCase({ childMaxEffort: true, freeMax: false })
// cambiar prompts/sesiones para evitar cache de turno: usar mismas sesiones con prompt distinto
async function ctxEv2(hooks, sid, model) {
  const ev = { sessionID: sid, agent: 'general', kind: 'primary', model: { ...model, variant: 'default' }, options: {}, messages: [{ role: 'user', content: 'TRIVIAL caso2' }] }
  await hooks.context(ev); return ev
}
ev = await ctxEv2(c.hooks, 'ses_child_free', { providerID: 'freeco', id: 'free-a' })
check('freeMax=false: hijo free -> max (child-max)', ev.options.reasoningEffort === 'max' && lastJ('ses_child_free').source === 'child-max', `${ev.options.reasoningEffort}/${lastJ('ses_child_free').source}`)
c.switched.length = 0
rev = await resEv(c.hooks, 'ses_child_free', { providerID: 'freeco', id: 'free-a' })
check('freeMax=false: model.resolve hijo free -> max', rev.model.variant === 'max' && c.switched.length === 1)
ev = await ctxEv2(c.hooks, 'ses_primary_free', { providerID: 'freeco', id: 'free-a' })
check('freeMax=false: primaria free -> clasificador (medium), no max', ev.options.reasoningEffort === 'medium' && lastJ('ses_primary_free').source === 'static', `${ev.options.reasoningEffort}/${lastJ('ses_primary_free').source}`)
c.switched.length = 0
rev = await resEv(c.hooks, 'ses_primary_free', { providerID: 'freeco', id: 'free-a' })
check('freeMax=false: model.resolve primaria free intacta', rev.model.variant === undefined && c.switched.length === 0)
ev = await ctxEv2(c.hooks, 'ses_child_paid', { providerID: 'paid', id: 'parent' })
check('freeMax=false: hijo pago -> clasificador (medium)', ev.options.reasoningEffort === 'medium' && lastJ('ses_child_paid').source === 'static', ev.options.reasoningEffort)
if (typeof c.cleanup === 'function') c.cleanup()
process.exit(ok ? 0 : 1)
