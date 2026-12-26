import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-eol')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

const { recordOutcome } = await import('../src/subagent.ts')
const pool = await import('../src/pool.ts')
pool.resetHealth()

let ok = true
const check = (label, condition, extra) => {
  if (!condition) ok = false
  console.log((condition ? 'OK  ' : 'FAIL') + ': ' + label + (extra !== undefined ? ' -> ' + extra : ''))
}

const eol = { type: 'provider.invalid-request', status: 410, message: "The model has reached its end of life on 2026-12-15 and is no longer available." }
const model = { providerID: 'vendor-a', modelID: 'modelo-retirado' }
const full = 'vendor-a/modelo-retirado'

check('usable antes de fallar', pool.usable(model) === true)
recordOutcome(full, { status: 'error', error: eol })
const rep = pool.healthReport().find((x) => x.model === full)
check('un solo 410 lo marca eol (no broken)', rep?.kind === 'eol', JSON.stringify(rep))
check('no usable de inmediato', pool.usable(model) === false)
check('no usable a las 23 h', pool.usable(model, Date.now() + 23 * 3600_000) === false)
check('usable pasadas 25 h', pool.usable(model, Date.now() + 25 * 3600_000) === true)

pool.resetHealth()
const withVariant = 'vendor-a/modelo-retirado#max'
recordOutcome(withVariant, { status: 'error', error: eol })
check('recordOutcome ignora #variant', pool.healthReport().some((x) => x.model === full && x.kind === 'eol'))

const circular = { type: 'provider.internal', message: 'boom' }
circular.self = circular
let threw = false
try {
  recordOutcome('p/circular', { status: 'error', error: circular })
} catch {
  threw = true
}
check('error circular no lanza en recordOutcome', threw === false)

fs.rmSync(stateRoot, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
