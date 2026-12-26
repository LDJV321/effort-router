import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-arch')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

// Mock del clasificador remoto: responde segun la palabra clave del request.
let mockCategory = 'implement'
globalThis.fetch = async (_url, opts) => {
  let req = ''
  try { req = JSON.parse(opts.body).state.request || '' } catch {}
  if (/HARD/.test(req)) mockCategory = 'hard'
  else if (/TRIVIAL/.test(req)) mockCategory = 'trivial'
  else if (/RESEARCH/.test(req)) mockCategory = 'research'
  else mockCategory = 'implement'
  return { ok: true, json: async () => ({ answers: { category: { choice: mockCategory, confidence: 0.9 } } }) }
}

const plugin = await import('../src/index.ts')
const pool = await import('../src/pool.ts')
const learn = await import('../src/learn.ts')

const allVariants = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }]
const mk = (providerID, modelID, paid, extra = {}) => ({
  providerID, modelID,
  cost: paid ? [{ input: 2, output: 2 }] : [{ input: 0, output: 0 }],
  limit: { context: 1_000_000 },
  capabilities: { tools: true, input: ['text', 'image'] },
  variants: allVariants,
  status: 'active', enabled: true,
  ...extra,
})
const catalog = [
  mk('paid', 'parent', true),
  mk('paid', 'other', true),
  mk('freeco', 'free-a', false),
  mk('freeco', 'free-b', false),
]

const parentPaid = { parentID: null, model: { providerID: 'paid', id: 'parent' } }
const parentFree = { parentID: null, model: { providerID: 'freeco', id: 'free-b' } }
const sessions = {
  ses_parent_paid: parentPaid,
  ses_parent_free: parentFree,
  ses_primary_paid: parentPaid,
  ses_primary_free: { parentID: null, model: { providerID: 'freeco', id: 'free-a' } },
  ses_child_free: { parentID: 'ses_parent_paid', model: { providerID: 'freeco', id: 'free-a' } },
  ses_child_free_inherited: { parentID: 'ses_parent_free', model: { providerID: 'freeco', id: 'free-b' } },
  ses_child_paid_fallback: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_child_paid_explicit: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'other' } },
  ses_child_paid_task_hard: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_child_paid_task_trivial: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_child_paid_learn: { parentID: 'ses_parent_paid', model: { providerID: 'paid', id: 'parent' } },
  ses_wf_free: { model: { providerID: 'freeco', id: 'free-a' }, metadata: { openchamber: { kind: 'workflow-agent', parentID: 'ses_parent_paid' } } },
  ses_wf_paid: { model: { providerID: 'paid', id: 'parent' }, metadata: { openchamber: { kind: 'workflow-agent', parentID: 'ses_parent_paid' } } },
  ses_child_retry: { parentID: 'ses_parent_paid', model: { providerID: 'freeco', id: 'free-a' } },
}

const hooks = {}
const switched = []
const ctx = {
  options: { mode: 'apply', chain: ['jev'], journal: true },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: catalog }) },
  session: {
    hook: async (n, fn) => { hooks[n] = fn; return { dispose() {} } },
    get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? parentPaid }),
    switchModel: async (p) => { switched.push(p) },
  },
  tool: { hook: async (n, fn) => { hooks['tool:' + n] = fn; return { dispose() {} } } },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}
const cleanup = await plugin.default.setup(ctx)
const resolveHook = hooks['experimental.model.resolve']
const contextHook = hooks.context
const retryHook = hooks.retry
const beforeHook = hooks['tool:execute.before']

let ok = true
const check = (l, c, x) => { if (!c) ok = false; console.log((c ? 'OK  ' : 'FAIL') + ': ' + l + (x !== undefined ? ' · ' + x : '')) }
const lastJournal = () => {
  const f = stateRoot + '/opencode/effort-router/decisions.jsonl'
  return fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
}
const lastOfSession = (sid) => lastJournal().filter((e) => e.sessionID === sid).pop()

async function ctxEvent(sessionID, model, prompt, agent = 'general') {
  const ev = {
    sessionID, agent, kind: 'primary',
    model: { ...model, variant: model.variant ?? 'default' },
    options: {},
    messages: [{ role: 'user', content: prompt }],
  }
  await contextHook(ev)
  return ev
}
async function resolveEvent(sessionID, model) {
  const ev = { sessionID, agent: 'general', kind: 'primary', model: { ...model } }
  await resolveHook(ev)
  return ev
}

// ---------- A. primaria ----------
let ev = await ctxEvent('ses_primary_free', { providerID: 'freeco', id: 'free-a' }, 'TRIVIAL algo', 'build')
check('primaria free -> max (free-max)', ev.options.reasoningEffort === 'max' && lastOfSession('ses_primary_free').source === 'free-max', `${ev.options.reasoningEffort} / ${lastOfSession('ses_primary_free').source}`)

ev = await ctxEvent('ses_primary_paid', { providerID: 'paid', id: 'parent' }, 'HARD refactor', 'build')
check('primaria pago -> clasificador segun tarea (hard->high)', ev.options.reasoningEffort === 'high' && lastOfSession('ses_primary_paid').source === 'jev', `${ev.options.reasoningEffort} / ${lastOfSession('ses_primary_paid').source}`)

switched.length = 0
let rev = await resolveEvent('ses_primary_free', { providerID: 'freeco', id: 'free-a' })
check('model.resolve primaria free -> variant max + persiste', rev.model.variant === 'max' && switched.some((s) => s.sessionID === 'ses_primary_free' && s.model?.variant === 'max'))
switched.length = 0
rev = await resolveEvent('ses_primary_paid', { providerID: 'paid', id: 'parent' })
check('model.resolve primaria pago intacta', rev.model.variant === undefined && switched.length === 0)

// ---------- B. subagente FREE -> max ----------
ev = await ctxEvent('ses_child_free', { providerID: 'freeco', id: 'free-a' }, 'HARD algo de subagente')
check('hijo free -> child-max max', ev.options.reasoningEffort === 'max' && lastOfSession('ses_child_free').source === 'child-max', `${ev.options.reasoningEffort} / ${lastOfSession('ses_child_free').source}`)

ev = await ctxEvent('ses_child_free_inherited', { providerID: 'freeco', id: 'free-b' }, 'TRIVIAL algo heredado')
check('hijo que hereda free del padre -> max', ev.options.reasoningEffort === 'max' && lastOfSession('ses_child_free_inherited').source === 'child-max', `${ev.options.reasoningEffort} / ${lastOfSession('ses_child_free_inherited').source}`)

switched.length = 0
rev = await resolveEvent('ses_child_free', { providerID: 'freeco', id: 'free-a' })
check('model.resolve hijo free -> variant max + persiste', rev.model.variant === 'max' && switched.some((s) => s.sessionID === 'ses_child_free' && s.model?.variant === 'max'))

// workflow-agent
ev = await ctxEvent('ses_wf_free', { providerID: 'freeco', id: 'free-a' }, 'TRIVIAL workflow')
check('workflow-agent (metadata) free -> child-max max', ev.options.reasoningEffort === 'max' && lastOfSession('ses_wf_free').source === 'child-max', `${ev.options.reasoningEffort} / ${lastOfSession('ses_wf_free').source}`)
switched.length = 0
rev = await resolveEvent('ses_wf_free', { providerID: 'freeco', id: 'free-a' })
check('model.resolve workflow free -> max', rev.model.variant === 'max' && switched.some((s) => s.sessionID === 'ses_wf_free'))

// ---------- C. subagente PAGO (fallback o pedido) -> router de razonamiento ----------
ev = await ctxEvent('ses_child_paid_fallback', { providerID: 'paid', id: 'parent' }, 'HARD tarea del hijo con modelo del padre')
let j = lastOfSession('ses_child_paid_fallback')
check('hijo con modelo PAGO del padre -> clasificador (hard->high), no max', ev.options.reasoningEffort === 'high' && j.source === 'jev' && j.kind !== 'child-max', `${ev.options.reasoningEffort} / ${j.source}`)

ev = await ctxEvent('ses_child_paid_explicit', { providerID: 'paid', id: 'other' }, 'TRIVIAL tarea con pago pedido')
j = lastOfSession('ses_child_paid_explicit')
check('hijo con PAGO explicito -> clasificador segun tarea (trivial->low)', ev.options.reasoningEffort === 'low' && j.source === 'jev', `${ev.options.reasoningEffort} / ${j.source}`)

ev = await ctxEvent('ses_child_paid_task_hard', { providerID: 'paid', id: 'parent' }, 'HARD depura un bug desconocido')
const hardEffort = ev.options.reasoningEffort
ev = await ctxEvent('ses_child_paid_task_trivial', { providerID: 'paid', id: 'parent' }, 'TRIVIAL renombra un simbolo')
const trivialEffort = ev.options.reasoningEffort
check('mismo modelo pago, distinta tarea -> distinto razonamiento', hardEffort === 'high' && trivialEffort === 'low', `hard=${hardEffort} trivial=${trivialEffort}`)

ev = await ctxEvent('ses_wf_paid', { providerID: 'paid', id: 'parent' }, 'HARD workflow con pago')
j = lastOfSession('ses_wf_paid')
check('workflow-agent (metadata) PAGO -> clasificador, no max', ev.options.reasoningEffort === 'high' && j.source === 'jev', `${ev.options.reasoningEffort} / ${j.source}`)

switched.length = 0
rev = await resolveEvent('ses_child_paid_fallback', { providerID: 'paid', id: 'parent' })
check('model.resolve hijo PAGO no fuerza max', rev.model.variant === undefined && switched.length === 0, JSON.stringify(rev.model))
rev = await resolveEvent('ses_wf_paid', { providerID: 'paid', id: 'parent' })
check('model.resolve workflow PAGO no fuerza max', rev.model.variant === undefined)

// ---------- D. pago explicito: R1 deja el modelo pedido ----------
const pinned = { tool: 'subagent', sessionID: 'ses_parent_paid', input: { agent: 'general', prompt: 'HARD tarea con modelo pedido', model: 'paid/other' } }
await beforeHook(pinned)
check('subagente con modelo pedido explicito: R1 lo respeta', pinned.input.model === 'paid/other', pinned.input.model)
const pinnedJournal = lastOfSession('ses_parent_paid')
check('diario subagent leave parent-pinned-model para pago pedido', pinnedJournal.kind === 'subagent' && pinnedJournal.source === 'leave' && pinnedJournal.why === 'parent-pinned-model', `${pinnedJournal.kind}/${pinnedJournal.source}/${pinnedJournal.why}`)

// ---------- D2. R1: modelo inexistente se sustituye; free/variante explicita se respeta ----------
const missing = { tool: 'subagent', sessionID: 'ses_parent_paid', input: { agent: 'general', prompt: 'HARD tarea con modelo inexistente', model: 'ghost/nope' } }
await beforeHook(missing)
check('R1 modelo inexistente se sustituye por free', missing.input.model !== 'ghost/nope' && /^freeco\/free-/.test(missing.input.model), missing.input.model)
const missingJ = lastOfSession('ses_parent_paid')
check('diario parent-model-missing', String(missingJ.why).includes('parent-model-missing:ghost/nope'), missingJ.why)

const pinnedFreeVariant = { tool: 'subagent', sessionID: 'ses_parent_paid', input: { agent: 'general', prompt: 'HARD tarea con free y variante explicitas', model: 'freeco/free-b#high' } }
await beforeHook(pinnedFreeVariant)
check('R1 free explicito con #variant se respeta', pinnedFreeVariant.input.model === 'freeco/free-b#high', pinnedFreeVariant.input.model)
const pfvJ = lastOfSession('ses_parent_paid')
check('diario parent-pinned-model (free con variante)', pfvJ.source === 'leave' && pfvJ.why === 'parent-pinned-model', pfvJ.source + '/' + pfvJ.why)

// ---------- E. retry-parent usa el modelo REAL del padre ----------
const beforeFree = { tool: 'subagent', sessionID: 'ses_parent_paid', input: { agent: 'general', prompt: 'HARD refactoriza todo el proyecto de extremo a extremo y mira la imagen foto.jpg' } }
await beforeHook(beforeFree)
check('delegacion free con vision elige freeco/free-a', beforeFree.input.model === 'freeco/free-a', beforeFree.input.model)
ev = await ctxEvent('ses_child_retry', { providerID: 'freeco', id: 'free-a' }, 'HARD algo del hijo')
check('hijo retry arranca en child-max de free-a', ev.options.reasoningEffort === 'max')

const err = { type: 'provider.transport', message: 'Timed out waiting for response headers' }
async function fail(providerID, id, label) {
  const rv = { sessionID: 'ses_child_retry', model: { providerID, id }, attempt: 2, error: err, decision: { retry: false } }
  await retryHook(rv)
  const sw = switched[switched.length - 1]
  const target = sw ? `${sw.model.providerID}/${sw.model.id}@${sw.model.variant || ''}` : 'none'
  check(label, rv.decision?.retry === true, target)
  return { target, sw }
}
let r1 = await fail('freeco', 'free-a', 'falla free-a -> rota a free-b')
check('rotacion 1 = freeco/free-b@max', r1.target === 'freeco/free-b@max', r1.target)
let r2 = await fail('freeco', 'free-b', 'falla free-b (sin mas free) -> cae al padre REAL paid/parent')
check('rotacion 2 = paid/parent (sessionParents = modelo del padre, no el free del hijo)', r2.target === 'paid/parent@' && r2.sw?.model?.providerID === 'paid' && r2.sw?.model?.id === 'parent', r2.target)
const entries = lastJournal()
const parentEntry = entries.filter((e) => e.kind === 'retry' && e.source === 'retry-parent').pop()
check('diario retry-parent = paid/parent', parentEntry?.model === 'paid/parent', parentEntry?.model)
// Al caer al padre PAGO, el siguiente contexto debe clasificar por tarea, no max.
switched.length = 0
ev = await ctxEvent('ses_child_retry', { providerID: 'paid', id: 'parent' }, 'HARD tarea recien caida al padre')
j = lastOfSession('ses_child_retry')
check('tras retry-parent a pago, el hijo se clasifica (hard->high), no max', ev.options.reasoningEffort === 'high' && j.source === 'jev', `${ev.options.reasoningEffort} / ${j.source}`)

// ---------- F. aprendizaje en hijo con modelo pago ----------
learn.bump('general#primary')
learn.bump('general#primary') // floor high
ev = await ctxEvent('ses_child_paid_learn', { providerID: 'paid', id: 'parent' }, 'TRIVIAL tarea que ya fue corregida antes')
j = lastOfSession('ses_child_paid_learn')
check('aprendizaje (piso general#primary=high) se aplica al hijo pago', ev.options.reasoningEffort === 'high' && String(j.source).includes('learn'), `${ev.options.reasoningEffort} / ${j.source}`)

if (typeof cleanup === 'function') cleanup()
process.exit(ok ? 0 : 1)
