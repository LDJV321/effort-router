import os from 'node:os'
import path from 'node:path'
const pool = await import('../src/pool.ts')
const { recordOutcome } = await import('../src/subagent.ts')
pool.resetHealth()
const cases = [
  ['quota', { type: 'provider.free-limit', message: 'Free usage limit reached' }, 'exhausted', 0],
  ['timeout', { type: 'provider.timeout', message: 'request timed out' }, 'stuck', 0],
  ['broken', { type: 'provider.internal', message: 'Internal Server Error' }, 'ok', 1],
  ['eol-status', { type: 'provider.invalid-request', status: 410, message: 'gone' }, 'eol', 0],
  ['eol-texto', { type: 'provider.invalid-request', message: 'The model X has reached its end of life and is no longer available.' }, 'eol', 0],
  ['deprecated', { type: 'provider.invalid-request', message: 'model deprecated by provider' }, 'eol', 0],
]
let ok = true
for (const [name, err, expectedKind, expectedFailures] of cases) {
  pool.resetHealth()
  recordOutcome('p/' + name, { status: 'error', error: err })
  const rep = pool.healthReport().find(x => x.model === 'p/' + name)
  const gotKind = rep?.kind ?? 'ninguno'
  const gotFailures = rep?.failures ?? 0
  const good = gotKind === expectedKind && gotFailures === expectedFailures
  if (!good) ok = false
  console.log((good ? 'OK  ' : 'FAIL') + ':', name, '-> kind=' + gotKind, 'failures=' + gotFailures)
}
pool.resetHealth()
const model = { providerID: 'p', modelID: 'eol24' }
recordOutcome('p/eol24', { status: 'error', error: { status: 410, message: 'end of life' } })
for (const [label, delta, expected] of [['inmediato', 0, false], ['23h', 23 * 3600_000, false], ['25h', 25 * 3600_000, true]]) {
  const u = pool.usable(model, Date.now() + delta)
  if (u !== expected) ok = false
  console.log((u === expected ? 'OK  ' : 'FAIL') + ': eol ' + label + ' usable=' + u)
}
process.exit(ok ? 0 : 1)
