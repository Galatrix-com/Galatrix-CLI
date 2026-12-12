// The REPL with piped input (a script): every line runs, in order, and stdin closing waits for the last answer. It
// used to cut the output when stdin closed while commands still ran in the editor, so a "retry" ran them twice.
//
// Run: pnpm --filter @galatrix/cli test   (builds first — it tests dist/, not src/)
import { WebSocketServer, type WebSocket } from 'ws'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(cliRoot, 'dist', 'cli.js')
if (!existsSync(CLI)) { console.error(`missing ${CLI} — run "pnpm --filter @galatrix/cli build" first`); process.exit(1) }

let pass = 0, fail = 0
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log('  ✓', name, detail && `(${detail})`) }
  else { fail++; console.error('  ✗', name, detail) }
}

const order: string[] = []
const wss = new WebSocketServer({ port: 0, path: '/cli-relay' })
wss.on('connection', (ws: WebSocket) => {
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as Record<string, unknown>
    if (m.type === 'hello-cli') { ws.send(JSON.stringify({ type: 'paired' })); return }
    if (m.type !== 'cmd') return
    order.push(String(m.line))
    // A slow editor: the first command takes longest, so answers would come back out of order if sent at once.
    const delay = String(m.line) === 'step 1' ? 600 : 100
    setTimeout(() => ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: `done: ${m.line}` }] })), delay)
  })
})
await new Promise<void>((res) => wss.on('listening', () => res()))
const port = (wss.address() as { port: number }).port

const out = await new Promise<string>((res) => {
  const p = spawn(process.execPath, [CLI, 'pair', 'GOODCODE', '--server', `http://127.0.0.1:${port}`], { stdio: ['pipe', 'pipe', 'pipe'] })
  let o = ''
  p.stdout.on('data', (d) => { o += d })
  p.on('close', () => res(o))
  p.stdin.end(['step 1', 'step 2', 'step 3', 'step 4', 'step 5'].join('\n') + '\n')
})
wss.close()
const done = [...out.matchAll(/done: (step \d)/g)].map((m) => m[1])
ok('every piped line is answered before the CLI exits', done.length === 5, done.join(','))
ok('answers come back in order', done.join(',') === 'step 1,step 2,step 3,step 4,step 5', done.join(','))
ok('the editor got them one after another, in order', order.join(',') === 'step 1,step 2,step 3,step 4,step 5', order.join(','))

if (fail) console.error(JSON.stringify(out))
// the relay ends the window halfway through a piped script: the lines left never ran, so the run failed
{
  const wss2 = new WebSocketServer({ port: 0, path: '/cli-relay' })
  wss2.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>
      if (m.type === 'hello-cli') { ws.send(JSON.stringify({ type: 'paired' })); return }
      if (m.line === 'step 2') { ws.send(JSON.stringify({ type: 'closed', reason: 'stopped' })); ws.close(); return }
      setTimeout(() => ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: `done: ${m.line}` }] })), 50)
    })
  })
  await new Promise<void>((res) => wss2.on('listening', () => res()))
  const port2 = (wss2.address() as { port: number }).port
  const code = await new Promise<number>((res) => {
    const p = spawn(process.execPath, [CLI, 'pair', 'GOODCODE', '--server', `http://127.0.0.1:${port2}`], { stdio: ['pipe', 'pipe', 'pipe'] })
    p.on('close', (c) => res(c ?? -1))
    p.stdin.end('step 1\nstep 2\nstep 3\n')
  })
  wss2.close()
  ok('a window ended mid-script exits non-zero', code === 1, `exit ${code}`)
}
console.log(`\ncliRepl: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
