import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-complete')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })
let jevFail = false
let jevChoice = 'implement'
globalThis.fetch = async (_url, opts) => {
  if (jevFail) return { ok: false, status: 500, json: async () => ({}) }
  let req = ''
  try { req = JSON.parse(opts.body).state.request || '' } catch {}
  if (/HARD/.test(req)) jevChoice = 'hard'
  else if (/TRIVIAL/.test(req)) jevChoice = 'trivial'
  else jevChoice = 'implement'
  return { ok: true, json: async () => ({ answers: { category: { choice: jevChoice, confidence: 0.9 } } }) }
}
const plugin = await import('../src/index.ts')
const pool = await import('../src/pool.ts')
const cands = await import('../src/candidates.ts')
const variants = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }]
const mk = (providerID, modelID, paid) => ({ providerID, modelID, cost: paid ? [{ input: 2, output: 2 }] : [{ input: 0, output: 0 }], limit: { context: 1_000_000 }, capabilities: { tools: true, input: ['text', 'image'] }, variants, status: 'active', enabled: true })
let catalog = [mk('paid', 'parent', true)]
const sessions = {
  ses_parent_paid: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
  ses_child_no_free: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_child_free: { parentID: 'ses_parent_paid', model: { providerID: 'freeco', id: 'free-a' } },
  ses_primary_paid: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
}
const hooks = {}; const switched = []
const ctx = {
  options: { mode: 'apply', chain: ['jev'], journal: true },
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
let ok = true
const check = (l, c, x) => { if (!c) ok = false; console.log((c ? 'OK  ' : 'FAIL') + ': ' + l + (x !== undefined ? ' · ' + x : '')) }
const lastJ = (sid) => fs.readFileSync(stateRoot + '/opencode/effort-router/decisions.jsonl', 'utf8').trim().split('\n').map(JSON.parse).filter((e) => e.sessionID === sid).pop()
async function ctxEv(sid, model, prompt, agent = 'general') {
  const ev = { sessionID: sid, agent, kind: 'primary', model: { ...model, variant: 'default' }, options: {}, messages: [{ role: 'user', content: prompt }] }
  await hooks.context(ev); return ev
}
async function beforeEv(sessionID, input) {
  const ev = { tool: 'subagent', sessionID, input }
  await hooks['tool:execute.before'](ev); return ev
}

// 1. Sin free: subagente cae al padre PAGO y se clasifica
let b = await beforeEv('ses_parent_paid', { agent: 'general', prompt: 'HARD tarea sin modelos free disponibles' })
let j = lastJ('ses_parent_paid')
check('sin free: execute.before deja el modelo del padre (leave)', b.input.model === undefined && j.source === 'leave' && j.why === 'no-writer-candidate', `${b.input.model}/${j.source}/${j.why}`)
let ev = await ctxEv('ses_child_no_free', { providerID: 'paid', id: 'parent' }, 'HARD tarea del hijo que cayo al padre pago')
check('sin free: hijo en padre pago -> clasificador hard=high (no max)', ev.options.reasoningEffort === 'high' && lastJ('ses_child_no_free').source === 'jev', `${ev.options.reasoningEffort}/${lastJ('ses_child_no_free').source}`)

// 2. Subagente pago del padre que falla: retry NO debe rotar a pago
switched.length = 0
const rvPaid = { sessionID: 'ses_child_no_free', model: { providerID: 'paid', id: 'parent' }, attempt: 2, error: { type: 'provider.transport', message: 'Timed out waiting for response headers' }, decision: { retry: false } }
await hooks.retry(rvPaid)
j = lastJ('ses_child_no_free')
check('fallo de hijo en pago del padre: retry-skip not-router-chosen, sin switch', j.kind === 'retry' && j.source === 'retry-skip' && switched.length === 0 && rvPaid.decision.retry === false, `${j.source}/${j.why}`)

// 3. Con free: el router de subagentes elige free-a; hijo free -> max
catalog = [mk('paid', 'parent', true), mk('freeco', 'free-a', false), mk('freeco', 'free-b', false)]
cands.invalidateCandidates()
b = await beforeEv('ses_parent_paid', { agent: 'general', prompt: 'HARD refactoriza todo el proyecto de extremo a extremo y mira la imagen foto.jpg' })
check('con free: subagente elige freeco/free-a', b.input.model === 'freeco/free-a', b.input.model)
ev = await ctxEv('ses_child_free', { providerID: 'freeco', id: 'free-a' }, 'HARD tarea del hijo free')
check('hijo free elegido por router -> child-max max', ev.options.reasoningEffort === 'max' && lastJ('ses_child_free').source === 'child-max', `${ev.options.reasoningEffort}/${lastJ('ses_child_free').source}`)

// 4. provider.internal: intento 2/3 no rota; 3/3 rota a free-b max + forced retry
switched.length = 0
const errInt = { type: 'provider.internal', message: 'content safety screening is temporarily unavailable' }
const r1 = { sessionID: 'ses_child_free', model: { providerID: 'freeco', id: 'free-a' }, attempt: 2, error: errInt, decision: { retry: true, delay: 2000 } }
await hooks.retry(r1)
j = lastJ('ses_child_free')
check('provider.internal intento 2/3: no rota (retry-ran), respeta delay de OpenCode', j.source === 'retry-ran' && switched.length === 0 && r1.decision.retry === true && r1.decision.delay === 2000, `${j.source}/${j.why}/${JSON.stringify(r1.decision)}`)
const r2 = { sessionID: 'ses_child_free', model: { providerID: 'freeco', id: 'free-a' }, attempt: 3, error: errInt, decision: { retry: false } }
await hooks.retry(r2)
j = lastJ('ses_child_free')
const sw = switched[switched.length - 1]
check('provider.internal intento 3/3: rota a freeco/free-b@max y fuerza retry', sw?.model?.providerID === 'freeco' && sw?.model?.id === 'free-b' && sw?.model?.variant === 'max' && r2.decision?.retry === true && r2.decision?.delay === 0, `${JSON.stringify(sw?.model)} ${JSON.stringify(r2.decision)}`)
check('provider.internal deja free-a en salud rota (1 fallo)', pool.usable({ providerID: 'freeco', modelID: 'free-a' }) === true && pool.healthReport().find((h) => h.model === 'freeco/free-a')?.failures === 1, JSON.stringify(pool.healthReport().find((h) => h.model === 'freeco/free-a')))

// 5. Primaria paga: remoto caido -> perfil estatico; luego cache
jevFail = true
ev = await ctxEv('ses_primary_paid', { providerID: 'paid', id: 'parent' }, 'TRIVIAL algo con remoto caido', 'build')
j = lastJ('ses_primary_paid')
check('remoto caido: primaria paga cae a perfil estatico build=medium', ev.options.reasoningEffort === 'medium' && j.source === 'static', `${ev.options.reasoningEffort}/${j.source}`)
jevFail = false
// mismo turno exacto -> cache (prompt identico)
ev = await ctxEv('ses_primary_paid', { providerID: 'paid', id: 'parent' }, 'TRIVIAL algo con remoto caido', 'build')
j = lastJ('ses_primary_paid')
check('mismo turno siguiente: primaria paga usa cache medium', ev.options.reasoningEffort === 'medium' && j.source === 'cache', `${ev.options.reasoningEffort}/${j.source}`)

if (typeof cleanup === 'function') cleanup()
process.exit(ok ? 0 : 1)
