// `npm test`: every scripts/*.test.mts, one after another, through tsx. (Run `npm run build` first — the tests drive
// the built dist/.)
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here).filter((f) => f.endsWith('.test.mts')).sort()
let failed = 0
for (const f of files) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(here, f)], { stdio: 'pipe', encoding: 'utf8', cwd: path.resolve(here, '..') })
  if (r.status === 0) console.log(`ok   ${f}`)
  else { failed++; console.log(`FAIL ${f}\n${r.stdout}${r.stderr}`) }
}
console.log(`\n${files.length - failed}/${files.length} passed`)
process.exit(failed ? 1 : 0)
