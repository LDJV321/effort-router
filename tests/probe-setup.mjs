import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-setup')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

// Sin cadena de clasificadores: no se despierta Ollama ni se consulta a remoto.
const m = await import('../src/index.ts')
const hooks = []
const ctx = {
  options: { mode: 'apply', chain: [] },
  location: { directory: os.tmpdir() },
  model: { list: async () => ({ data: [] }) },
  session: {
    hook: async (n) => { hooks.push(n); return { dispose() {} } },
    get: async () => ({ data: { parentID: null, model: { providerID: 'p', id: 'm' } } }),
    switchModel: async () => ({}),
  },
  tool: { hook: async (n) => { hooks.push('tool:' + n); return { dispose() {} } } },
  command: { transform: async () => ({ dispose() {} }) },
  event: { subscribe: () => ({}) },
}
const timer = setTimeout(() => { console.log('FAIL: COLGADO'); process.exit(1) }, 15000)
try {
  const cleanup = await m.default.setup(ctx)
  clearTimeout(timer)
  const expected = ['experimental.model.resolve', 'context', 'retry', 'tool:execute.before', 'tool:execute.after']
  const ok = expected.every((name) => hooks.includes(name))
  console.log((ok ? 'OK  ' : 'FAIL') + ': setup registra hooks (' + hooks.join(', ') + ')')
  if (typeof cleanup === 'function') { cleanup(); console.log('OK  : cleanup') }
  fs.rmSync(stateRoot, { recursive: true, force: true })
  process.exit(ok ? 0 : 1)
} catch (e) {
  clearTimeout(timer)
  console.log('FAIL: LANZO ' + String(e.message ?? e).slice(0, 150))
  process.exit(2)
}
