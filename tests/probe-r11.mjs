import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-r11')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

const plugin = await import('../src/index.ts')
const candidatesMod = await import('../src/candidates.ts')
const { decideSubagent } = await import('../src/subagent.ts')

let ok = true
const check = (label, condition, extra) => {
  if (!condition) ok = false
  console.log((condition ? 'OK  ' : 'FAIL') + ': ' + label + (extra !== undefined ? ' -> ' + extra : ''))
}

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
  model({ providerID: 'freeco', modelID: 'plain-free', variants: [] }),
  model({ providerID: 'freeco', modelID: 'think-free', limit: { context: 1_000_000 }, variants: [{ id: 'none' }, { id: 'thinking' }] }),
  model({ providerID: 'freeco', modelID: 'level-free', limit: { context: 1_000_000 }, variants: [{ id: 'low' }, { id: 'max' }] }),
]

// 1. Catalogo: los modelos sin niveles ya entran al pool con su maxVariant.
candidatesMod.invalidateCandidates()
const candidates = await candidatesMod.loadCandidates(async () => ({ data: catalog }), { force: true })
const plain = candidates.find((c) => c.modelID === 'plain-free')
const think = candidates.find((c) => c.modelID === 'think-free')
const level = candidates.find((c) => c.modelID === 'level-free')
check('plain-free entra al pool', Boolean(plain), JSON.stringify(plain))
check('plain-free maxVariant=default y maxEffort undefined', plain?.maxVariant === 'default' && plain?.maxEffort === undefined)
check('think-free maxVariant=thinking y maxEffort undefined', think?.maxVariant === 'thinking' && think?.maxEffort === undefined)
check('level-free maxVariant=max y maxEffort=max', level?.maxVariant === 'max' && level?.maxEffort === 'max')

const parentCandidate = {
  providerID: 'paid', modelID: 'parent', free: false, context: 1_000_000, tools: true, vision: true,
  variants: ['low', 'high', 'max'], maxEffort: 'max', maxVariant: 'max', capability: 95,
}
const baseContext = {
  candidates, allModels: catalog,
  parentModel: 'paid/parent', parentCandidate,
  taskCategory: 'research', taskSize: 'small', speedBias: 'off',
}

// 2. Seleccion: bounded puede elegir un modelo sin niveles (default).
const bounded = decideSubagent({ agent: 'explore', prompt: 'revisa este archivo' }, baseContext)
check('bounded elige plain-free con effort default', bounded.kind === 'set' && bounded.model === 'freeco/plain-free' && bounded.effort === 'default', JSON.stringify(bounded))

// 3. Seleccion: writer puede elegir un modelo thinking (variante maxima thinking).
const thinkOnly = { ...baseContext, candidates: [think], taskCategory: 'implement', taskSize: 'large' }
const writer = decideSubagent({ agent: 'general', prompt: 'implementa el modulo' }, thinkOnly)
check('writer elige think-free con effort thinking', writer.kind === 'set' && writer.model === 'freeco/think-free' && writer.effort === 'thinking', JSON.stringify(writer))

// 4. Integracion con hooks: context/model.resolve no rompen con plain ni thinking.
const hooks = {}
const switched = []
const sessions = {
  ses_parent: { parentID: null, model: { providerID: 'paid', id: 'parent' } },
  ses_child_plain: { parentID: 'ses_parent', model: { providerID: 'freeco', id: 'plain-free' } },
  ses_child_think: { parentID: 'ses_parent', model: { providerID: 'freeco', id: 'think-free' } },
}
const ctx = {
  options: { mode: 'apply', chain: [], journal: true },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: catalog }) },
  session: {
    hook: async (name, fn) => { hooks[name] = fn; return { dispose() {} } },
    get: async ({ sessionID }) => ({ data: sessions[sessionID] ?? sessions.ses_parent }),
    switchModel: async (payload) => { switched.push(payload) },
  },
  tool: { hook: async (name, fn) => { hooks['tool:' + name] = fn; return { dispose() {} } } },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}
const cleanup = await plugin.default.setup(ctx)

const plainCtx = {
  sessionID: 'ses_child_plain', agent: 'general', kind: 'primary',
  model: { providerID: 'freeco', id: 'plain-free', variant: 'default' },
  options: {}, messages: [{ role: 'user', content: 'hola' }],
}
await hooks.context(plainCtx)
check('context hijo plain no falla ni fuerza effort', plainCtx.options.reasoningEffort === undefined)

const thinkCtx = {
  sessionID: 'ses_child_think', agent: 'general', kind: 'primary',
  model: { providerID: 'freeco', id: 'think-free', variant: 'default' },
  options: {}, messages: [{ role: 'user', content: 'hola' }],
}
await hooks.context(thinkCtx)
check('context hijo thinking no inyecta reasoningEffort invalido', thinkCtx.options.reasoningEffort === undefined)

const thinkResolve = {
  sessionID: 'ses_child_think', agent: 'general', kind: 'primary',
  model: { providerID: 'freeco', id: 'think-free', variant: 'default' },
}
await hooks['experimental.model.resolve'](thinkResolve)
check('model.resolve hijo thinking aplica variant thinking', thinkResolve.model.variant === 'thinking', JSON.stringify(thinkResolve.model))
check('switchModel persiste variant thinking', switched.some((s) => s.sessionID === 'ses_child_think' && s.model?.variant === 'thinking'))

const plainResolve = {
  sessionID: 'ses_child_plain', agent: 'general', kind: 'primary',
  model: { providerID: 'freeco', id: 'plain-free', variant: 'default' },
}
await hooks['experimental.model.resolve'](plainResolve)
check('model.resolve hijo plain deja default sin romper', plainResolve.model.variant === 'default')

const journalFile = path.join(stateRoot, 'opencode', 'effort-router', 'decisions.jsonl')
const entries = fs.existsSync(journalFile)
  ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []
const plainEntry = entries.find((e) => e.sessionID === 'ses_child_plain' && e.kind === 'primary')
const thinkEntry = entries.find((e) => e.sessionID === 'ses_child_think' && e.source === 'child-max')
check('diario hijo plain = child-default', plainEntry?.source === 'child-default' && plainEntry?.effort === null, JSON.stringify(plainEntry))
check('diario hijo thinking = child-max thinking', thinkEntry?.source === 'child-max' && thinkEntry?.effort === 'thinking', JSON.stringify(thinkEntry))

if (typeof cleanup === 'function') cleanup()
fs.rmSync(stateRoot, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
