// `npm test` for the CLI wherever it lives. Inside the Galatrix monorepo the shared runner globs scripts/*.test.mts;
// the CLI is also published on its own (pack.bat → the public CLI repo), where that runner does not exist, so each
// test file runs here, one after another, through tsx. A file is a test when its name ends in .test.mts.
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const shared = path.resolve(here, '../../../scripts/run-tests.mjs')
if (existsSync(shared)) process.exit(spawnSync(process.execPath, [shared], { stdio: 'inherit', cwd: path.resolve(here, '..') }).status ?? 1)

const files = readdirSync(here).filter((f) => f.endsWith('.test.mts')).sort()
let failed = 0
for (const f of files) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(here, f)], { stdio: 'pipe', encoding: 'utf8', cwd: path.resolve(here, '..') })
  if (r.status === 0) console.log(`ok   ${f}`)
  else { failed++; console.log(`FAIL ${f}\n${r.stdout}${r.stderr}`) }
}
console.log(`\n${files.length - failed}/${files.length} passed`)
process.exit(failed ? 1 : 0)
