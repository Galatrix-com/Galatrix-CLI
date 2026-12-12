// `npm test`: every scripts/*.test.mts, one after another, through tsx. Where this package sits inside the workspace
// it is developed in, that workspace's own test runner is used instead.
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const shared = path.resolve(here, '../../../scripts/run-tests.mjs')
// The workspace is recognised by its pnpm-workspace.yaml as well, so a stray file of that name elsewhere is not run.
if (existsSync(shared) && existsSync(path.resolve(here, '../../../pnpm-workspace.yaml'))) process.exit(spawnSync(process.execPath, [shared], { stdio: 'inherit', cwd: path.resolve(here, '..') }).status ?? 1)

const files = readdirSync(here).filter((f) => f.endsWith('.test.mts')).sort()
let failed = 0
for (const f of files) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(here, f)], { stdio: 'pipe', encoding: 'utf8', cwd: path.resolve(here, '..') })
  if (r.status === 0) console.log(`ok   ${f}`)
  else { failed++; console.log(`FAIL ${f}\n${r.stdout}${r.stderr}`) }
}
console.log(`\n${files.length - failed}/${files.length} passed`)
process.exit(failed ? 1 : 0)
