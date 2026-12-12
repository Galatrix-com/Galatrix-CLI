// Command-line arguments and connection errors: what a user or an AI app's config passes, and what they read back.
//
// Run: pnpm --filter @galatrix/cli test   (builds first — it tests dist/, not src/)
import { WebSocketServer, type WebSocket } from 'ws'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(cliRoot, 'dist', 'cli.js')
if (!existsSync(CLI)) { console.error(`missing ${CLI} — run "pnpm --filter @galatrix/cli build" first`); process.exit(1) }
const { connectError } = await import(new URL('file:///' + path.join(cliRoot, 'dist', 'session.js').replace(/\\/g, '/')).href) as typeof import('../src/session.ts')
const version = (JSON.parse(readFileSync(path.join(cliRoot, 'package.json'), 'utf8')) as { version: string }).version

let pass = 0, fail = 0
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log('  ✓', name, detail && `(${detail})`) }
  else { fail++; console.error('  ✗', name, detail) }
}
const run = (args: string[], stdin = '') => new Promise<{ code: number; out: string; err: string }>((res) => {
  const p = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', (d) => { out += d })
  p.stderr.on('data', (d) => { err += d })
  p.on('close', (code) => res({ code: code ?? -1, out, err }))
  p.stdin.end(stdin)
})

{
  const v = await run(['--version'])
  ok('--version prints the package version', v.code === 0 && v.out.trim() === version, v.out.trim())
  const h = await run(['mcp', '--help'])
  ok('mcp --help prints the usage (not taken for a code, not waiting on stdin)', h.code === 0 && /galatrix mcp/.test(h.out) && /editor-api\.galatrix\.com/.test(h.out), h.out.split('\n')[0])
  const none = await run(['pair'])
  ok('pair with no code prints the usage and fails', none.code === 1 && /galatrix pair <code>/.test(none.err))
}

// --server before the code works (an AI app's config may put it first)
{
  const wss = new WebSocketServer({ port: 0, path: '/cli-relay' })
  let gotCode = ''
  wss.on('connection', (ws: WebSocket) => ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as Record<string, unknown>
    if (m.type === 'hello-cli') { gotCode = String(m.code); ws.send(JSON.stringify({ type: 'paired' })) }
    else if (m.type === 'cmd') ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: `did: ${m.line}` }] }))
  }))
  await new Promise<void>((res) => wss.on('listening', () => res()))
  const port = (wss.address() as { port: number }).port
  const r = await run(['pair', '--server', `http://127.0.0.1:${port}`, 'ABCDE-FGHIJ', 'scene'])
  ok('pair --server <url> <code> "<cmd>" works in that order', r.code === 0 && gotCode === 'ABCDE-FGHIJ' && /did: scene/.test(r.out), `${gotCode} ${r.out.trim()}`)
  const bare = await run(['pair', 'ABCDE-FGHIJ', '--server', `localhost:${port}`, 'scene'])
  ok('a bare localhost address means http (not https)', bare.code === 0 && /did: scene/.test(bare.out), (bare.out + bare.err).trim().slice(0, 80))
  const lookalike = await run(['pair', 'ABCDE-FGHIJ', '--server', 'localhost.invalid', 'scene'])
  ok('…but localhost.<something> is a real host, so https', /https:\/\/localhost\.invalid/.test(lookalike.err), lookalike.err.trim().slice(0, 90))
  wss.close()
}

// connection errors say what to change
{
  const refused = connectError('http://localhost:4005', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4005'), { code: 'ECONNREFUSED' }))
  ok('refused → points at --server for the hosted editor', /nothing is answering/.test(refused) && /--server https:\/\/editor-api\.galatrix\.com/.test(refused), refused)
  const notFound = connectError('https://editr-api.galatrix.com', Object.assign(new Error('getaddrinfo ENOTFOUND editr-api.galatrix.com'), { code: 'ENOTFOUND' }))
  ok('unknown host → check the address', /can't find the server/.test(notFound), notFound)
  const notOurs = connectError('https://example.com', new Error('Unexpected server response: 404'))
  ok('another server → not a Galatrix editor server', /not a Galatrix editor server \(HTTP 404\)/.test(notOurs), notOurs)
  const dead = await run(['pair', 'ABCDE-FGHIJ', '--server', 'http://127.0.0.1:1', 'scene'])
  ok('a real refused connection reads that way', dead.code === 1 && /nothing is answering/.test(dead.err), dead.err.trim())
}

console.log(`\ncliArgs: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
