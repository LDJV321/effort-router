import os from 'node:os'
import path from 'node:path'
for (const m of ['config','candidates','local','classifier','index']) {
  try { await import(`../src/${m}.ts`); console.log('  OK '+m) } catch (e) { console.log('  FAIL '+m+': '+e.message.slice(0,130)) }
}
