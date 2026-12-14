// Builds galatrix.mcpb, the one-click Claude Desktop extension: the compiled CLI, its one runtime
// dependency (ws), and mcpb/manifest.json, packed with the official mcpb tool. Run: npm run mcpb
// The manifest's version follows package.json, so one bump covers npm and the extension.
import { execSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stage = path.join(root, 'build', 'mcpb')
const out = path.join(root, 'galatrix.mcpb')
const sh = (cmd, cwd = root) => execSync(cmd, { cwd, stdio: 'inherit' })

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(path.join(root, 'mcpb', 'manifest.json'), 'utf8'))
manifest.version = pkg.version

sh('npm run build')
rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true })
for (const f of ['LICENSE', 'NOTICE']) cpSync(path.join(root, f), path.join(stage, f))
cpSync(path.join(root, 'mcpb', 'icon.png'), path.join(stage, 'icon.png'))
writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
// "type": "module" is what lets Node load dist/*.js as ES modules; dependencies are what to bundle.
const slim = { name: pkg.name, version: pkg.version, license: pkg.license, type: pkg.type, dependencies: pkg.dependencies }
writeFileSync(path.join(stage, 'package.json'), JSON.stringify(slim, null, 2) + '\n')

sh('npm install --omit=dev --no-package-lock --no-audit --no-fund --ignore-scripts', stage)
sh(`npx -y @anthropic-ai/mcpb validate manifest.json`, stage)
rmSync(out, { force: true })
sh(`npx -y @anthropic-ai/mcpb pack . "${out}"`, stage)
console.log(`\n${path.relative(root, out)} ${pkg.version}`)
