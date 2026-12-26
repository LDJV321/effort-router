import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stateRoot = path.join(os.tmpdir(), 'effort-router-tests', 'state-seguridad')
process.env.XDG_STATE_HOME = stateRoot
fs.rmSync(stateRoot, { recursive: true, force: true })

const { decideSubagent } = await import('../src/subagent.ts')
const { readJsonLimited } = await import('../src/http.ts')

let ok = true
const check = (label, condition, extra) => {
  if (!condition) ok = false
  console.log((condition ? 'OK  ' : 'FAIL') + ': ' + label + (extra !== undefined ? ' -> ' + extra : ''))
}

const freeA = {
  providerID: 'freeco', modelID: 'free-a', free: true, context: 262_000,
  tools: true, vision: true, variants: ['low', 'high', 'max'], maxEffort: 'max', capability: 105,
}
const parentPaid = {
  providerID: 'paid', modelID: 'parent', free: false, context: 1_000_000,
  tools: true, vision: true, variants: ['low', 'high', 'max'], maxEffort: 'max', capability: 105,
}
const baseContext = {
  candidates: [freeA],
  parentModel: 'paid/parent',
  parentCandidate: parentPaid,
  taskCategory: 'implement',
  taskSize: 'medium',
  speedBias: 'off',
}

// R1: catalogo completo desconocido (allModels vacio) -> respetar el modelo pedido.
{
  const input = { agent: 'general', prompt: 'HARD tarea', model: 'paid/other' }
  const choice = decideSubagent(input, { ...baseContext, allModels: [] })
  check('R1 sin catalogo completo respeta modelo pedido', choice.kind === 'leave' && choice.reason === 'parent-pinned-model', JSON.stringify(choice))
  check('R1 no muta el input', input.model === 'paid/other')
}

// R1: modelo inexistente no muta el contexto ni el input.
{
  const input = { agent: 'general', prompt: 'HARD tarea', model: 'ghost/nope' }
  const context = { ...baseContext, allModels: [parentPaid, freeA] }
  const snapshot = JSON.stringify(context)
  const choice = decideSubagent(input, context)
  check('R1 modelo inexistente se sustituye por free', choice.kind === 'set' && choice.model === 'freeco/free-a', JSON.stringify(choice))
  check('R1 no muta context readonly', JSON.stringify(context) === snapshot && !('parentModelMissing' in context))
  check('R1 no muta input original', input.model === 'ghost/nope')
}

// R1: pago pedido presente en catalogo completo se respeta.
{
  const paidOther = { ...parentPaid, modelID: 'other' }
  const input = { agent: 'general', prompt: 'HARD tarea', model: 'paid/other#high' }
  const choice = decideSubagent(input, { ...baseContext, allModels: [parentPaid, paidOther, freeA] })
  check('R1 pago pedido con #variant se respeta', choice.kind === 'leave' && choice.reason === 'parent-pinned-model', JSON.stringify(choice))
}

// Limite de respuesta JSON: texto grande se rechaza.
{
  let rejected = false
  try {
    await readJsonLimited({ text: async () => 'x'.repeat(200) }, 64)
  } catch {
    rejected = true
  }
  check('readJsonLimited rechaza cuerpo grande', rejected)
  const parsed = await readJsonLimited({ json: async () => ({ ok: true }) })
  check('readJsonLimited acepta mock json()', parsed?.ok === true)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"a":1}'))
      controller.close()
    },
  })
  const fromStream = await readJsonLimited({ body: stream })
  check('readJsonLimited lee stream', fromStream?.a === 1)
}

fs.rmSync(stateRoot, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
