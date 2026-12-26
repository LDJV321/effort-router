/**
 * Verifica que los arneses detecten fallos de verdad y no solo confien en el
 * codigo de salida: un probe que no emite ningun check se considera fallo.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')

// Stub minimo de @opencode/plugin para correr el plugin fuera de OpenChrome.
// (En produccion OpenCode inyecta el modulo real.)
const stubDir = path.join(repo, 'node_modules', '@opencode', 'plugin')
if (!fs.existsSync(path.join(stubDir, 'index.mjs'))) {
  fs.mkdirSync(stubDir, { recursive: true })
  fs.writeFileSync(
    path.join(stubDir, 'package.json'),
    JSON.stringify({ name: '@opencode/plugin', version: '0.0.0-test', type: 'module', exports: './index.mjs' }, null, 2),
  )
  fs.writeFileSync(path.join(stubDir, 'index.mjs'), 'export const Plugin = { define: (x) => x }\n')
}

const probes = [
  'mods.mjs',
  'probe-setup.mjs',
  'probe-architecture.mjs',
  'probe-toggles.mjs',
  'probe-variant-persist.mjs',
  'probe-fixes.mjs',
  'probe-cycle.mjs',
  'probe-goactive.mjs',
  'probe-clasificacion.mjs',
  'probe-eol.mjs',
  'probe-seguridad.mjs',
  'probe-r11.mjs',
  'probe-complete.mjs',
]

// Probes de existencia/setup que no tienen por que emitir checks `OK  :`.
const noCheckRequired = new Set(['mods.mjs', 'probe-setup.mjs'])

let failed = 0
let totalOk = 0
for (const name of probes) {
  const file = path.join(here, name)
  const res = spawnSync(process.execPath, [file], {
    cwd: here,
    encoding: 'utf8',
    timeout: 60_000,
  })
  const out = `${res.stdout || ''}\n${res.stderr || ''}`
  const actualFails = out
    .split(/\r?\n/)
    .filter((line) => /^\s*(FAIL|FAIL:)/.test(line) || line.includes(' FAIL:'))
  const okCount = (out.match(/^\s*OK\s*[:\s]/gm) || []).length
  totalOk += okCount
  const hasChecks = noCheckRequired.has(name) || okCount > 0
  const good = res.status === 0 && actualFails.length === 0 && hasChecks
  if (!good) {
    failed += 1
    console.log(`FAIL  ${name} (exit=${res.status}${res.error ? `, ${res.error.message}` : ''}${!hasChecks ? ', sin checks' : ''})`)
    for (const line of actualFails.slice(0, 10)) console.log(`      ${line.trim()}`)
    if (actualFails.length === 0) {
      console.log(`      ${out.trim().split(/\r?\n/).slice(-8).join('\n      ')}`)
    }
  } else {
    const tail = noCheckRequired.has(name) ? '' : ` (${okCount} OK)`
    console.log(`OK    ${name}${tail}`)
  }
}

console.log('')
console.log(`Probes: ${probes.length - failed}/${probes.length} OK | checks OK: ${totalOk}`)
process.exit(failed === 0 ? 0 : 1)
