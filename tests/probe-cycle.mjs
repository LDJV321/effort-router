import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-cycle')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })
const plugin = await import('../src/index.ts')
const pool = await import('../src/pool.ts')
const hooks = {}
const switched = []
const model = (over, opts = {}) => ({
  cost: opts.paid ? [{ input: 1, output: 1 }] : [{ input: 0, output: 0 }],
  limit: { context: 1_000_000 }, capabilities: { tools: true, input: opts.vision === false ? ['text'] : ['text', 'image'] },
  variants: opts.variants ?? [{ id: 'low' }, { id: 'high' }, { id: 'max' }], status: 'active', enabled: true, ...over,
})
const catalog = [
  model({ providerID: 'paid', modelID: 'parent' }, { paid: true }),
  model({ providerID: 'vendor-a', modelID: 'm-a' }),
  model({ providerID: 'vendor-a', modelID: 'm-b' }),
  model({ providerID: 'vendor-a', modelID: 'm-c' }),
  model({ providerID: 'freeco', modelID: 'alt-high' }, { variants: [{ id: 'low' }, { id: 'high' }] }),
  model({ providerID: 'freeco', modelID: 'alt-low', limit: { context: 262144 } }),
]
const sessions = {
  ses_parent: { parentID: null, model: { providerID: 'paid', id: 'parent', variant: 'max' } },
  ses_child: { parentID: 'ses_parent', model: { providerID: 'paid', id: 'parent', variant: 'max' } },
}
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

// reloj simulado
const realNow = Date.now
let fakeNow = realNow()
Date.now = () => fakeNow

// delegacion inicial: general con vision y tarea large -> elige m-a (108.34)
const before = { tool: 'subagent', sessionID: 'ses_parent', input: { agent: 'general', prompt: 'Mira la imagen foto.jpg; refactoriza todo el proyecto de extremo a extremo, implementa y reescribe la arquitectura completa' } }
await hooks['tool:execute.before'](before)
check('delegacion inicial elige vendor-a/m-a', before.input.model === 'vendor-a/m-a', before.input.model)

// guardar parent para fallback: correr context del hijo
const childCtx = { sessionID: 'ses_child', agent: 'general', kind: 'primary', model: { providerID: 'paid', id: 'parent', variant: 'default' }, options: {}, messages: [{ role: 'user', content: 'hola' }] }
await hooks.context(childCtx)
check('hijo con modelo pago se clasifica (no max)', childCtx.options.reasoningEffort !== 'max', childCtx.options.reasoningEffort)

const err = { type: 'provider.transport', message: 'Timed out waiting for response headers' }
async function fail(providerID, id, minutes, label) {
  fakeNow = realNow() + minutes * 60_000
  const ev = { sessionID: 'ses_child', model: { providerID, id }, attempt: 2, error: err, decision: { retry: false } }
  await hooks.retry(ev)
  const sw = switched[switched.length - 1]
  const target = sw ? `${sw.model.providerID}/${sw.model.id}@${sw.model.variant || ''}` : 'none'
  check(label, ev.decision?.retry === true && sw !== undefined, target)
  return target
}

let t = await fail('vendor-a', 'm-a', 0, 'falla m-a -> prefiere otro proveedor (freeco/alt-high@high)')
check('rotacion 1 = freeco/alt-high@high', t === 'freeco/alt-high@high', t)
t = await fail('freeco', 'alt-high', 6, 'falla alt-high a los 6 min (m-a usable pero vetado) -> vendor-a/m-b')
check('no reusa m-a aunque su stuck de 5 min vencio', t === 'vendor-a/m-b@max', t)
t = await fail('vendor-a', 'm-b', 7, 'falla m-b -> vendor-a/m-c')
check('rotacion 3 = vendor-a/m-c@max', t === 'vendor-a/m-c@max', t)
t = await fail('vendor-a', 'm-c', 8, 'falla m-c -> siguiente no intentado freeco/alt-low')
check('rotacion 4 = freeco/alt-low@max', t === 'freeco/alt-low@max', t)
t = await fail('freeco', 'alt-low', 9, 'falla alt-low -> sin nuevos, cae al padre')
check('rotacion 5 = paid/parent (fallback padre)', t === 'paid/parent@', t)

// tras 60 min, m-a (intentado en min 0) vuelve a estar disponible; m-b (min 6) aun no
t = await fail('freeco', 'alt-low', 62, 'TTL 60 min: m-a (min 0) vuelve; m-b (min 6) sigue vetado')
check('a los 62 min reusa vendor-a/m-a@max', t === 'vendor-a/m-a@max', t)

const journal = fs.readFileSync(stateRoot + '/opencode/effort-router/decisions.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const switches = journal.filter((e) => e.kind === 'retry' && e.source === 'retry-switch').map((e) => e.model)
console.log('secuencia retry-switch:', switches.join(' -> '))
check('secuencia sin ciclos: alt-high, m-b, m-c, alt-low, m-a', JSON.stringify(switches) === JSON.stringify(['freeco/alt-high','vendor-a/m-b','vendor-a/m-c','freeco/alt-low','vendor-a/m-a']))
Date.now = realNow
if (typeof cleanup === 'function') cleanup()
process.exit(ok ? 0 : 1)
