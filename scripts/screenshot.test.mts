// `screenshot` over the CLI: the editor answers with a data: URL on the result line, and the CLI writes it to a
// file instead of printing it. Covers the line rewrite (the file name stays here, the format goes to the editor),
// the save (named, default-named, a format the editor changed) and one end-to-end run of the BUILT CLI against a
// fake relay that answers like the editor does.
//
// Run: npm test   (builds first — it tests dist/, not src/)
import { WebSocketServer, type WebSocket } from 'ws'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(cliRoot, 'dist', 'cli.js')
if (!existsSync(CLI)) { console.error(`missing ${CLI} — run "npm run build" first`); process.exit(1) }
const { takeScreenshotPath, saveImages } = await import(new URL('file:///' + path.join(cliRoot, 'dist', 'screenshot.js').replace(/\\/g, '/')).href) as typeof import('../src/screenshot.ts')

let pass = 0, fail = 0
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log('  ✓', name, detail && `(${detail})`) }
  else { fail++; console.error('  ✗', name, detail) }
}

// A real 1×1 PNG, so the bytes on disk can be checked against what was sent.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_URL = `data:image/png;base64,${PNG_B64}`
const JPG_URL = `data:image/jpeg;base64,${PNG_B64}` // the bytes do not matter for the naming rule

// ── the line rewrite ──────────────────────────────────────────────────────────────────────────────────
{
  ok('no file → line unchanged', takeScreenshotPath('screenshot game 800').line === 'screenshot game 800')
  ok('no file → no out', takeScreenshotPath('screenshot').out === undefined)
  const a = takeScreenshotPath('screenshot shot.png')
  ok('file → taken off the line, its format sent', a.line === 'screenshot png' && a.out === 'shot.png', JSON.stringify(a))
  const b = takeScreenshotPath('screenshot game ./out/view.jpeg 640')
  ok('.jpeg → jpg, other words kept', b.line === 'screenshot game 640 jpg' && b.out === './out/view.jpeg', JSON.stringify(b))
  const c = takeScreenshotPath('screenshot webp shot.png')
  ok('an explicit format wins over the extension', c.line === 'screenshot webp' && c.out === 'shot.png', JSON.stringify(c))
  const d = takeScreenshotPath('screenshot "C:/My Shots/a b.png" game')
  ok('a quoted path with spaces', d.line === 'screenshot game png' && d.out === 'C:/My Shots/a b.png', JSON.stringify(d))
  ok('other commands untouched', takeScreenshotPath('spawn box shot.png').line === 'spawn box shot.png')
}

// ── the save ──────────────────────────────────────────────────────────────────────────────────────────
const dir = mkdtempSync(path.join(tmpdir(), 'galatrix-shot-'))
try {
  const named = path.join(dir, 'named.png')
  const shown = saveImages([{ kind: 'ok', text: 'screenshot: scene view', image: PNG_URL }, { kind: 'info', text: 'note' }], named)
  ok('named file written with the sent bytes', existsSync(named) && readFileSync(named).equals(Buffer.from(PNG_B64, 'base64')))
  ok('the data never reaches the printout', shown.every((l) => !('image' in l) && !l.text.includes('base64')), JSON.stringify(shown).slice(0, 80))
  ok('says where it went', shown.some((l) => l.kind === 'ok' && l.text === `saved → ${named}`))
  ok('other lines pass through in order', shown[shown.length - 1]!.text === 'note')

  const wrongExt = path.join(dir, 'wanted.png')
  const s2 = saveImages([{ kind: 'ok', text: 'x', image: JPG_URL }], wrongExt)
  ok('a JPEG sent for a .png name is saved as .jpg', existsSync(path.join(dir, 'wanted.jpg')) && !existsSync(wrongExt))
  ok('…and the line says so', s2.some((l) => l.kind === 'info' && /saved as wanted\.jpg/.test(l.text)))

  const cwd = process.cwd()
  process.chdir(dir)
  try {
    saveImages([{ kind: 'ok', text: 'x', image: PNG_URL }], undefined, new Date(2026, 11, 11, 14, 25, 30))
    ok('no name → galatrix-screenshot-<local time>.png here', existsSync(path.join(dir, 'galatrix-screenshot-20261211-142530.png')), readdirSync(dir).join(','))
    saveImages([{ kind: 'ok', text: 'x', image: PNG_URL }], undefined, new Date(2026, 11, 11, 14, 25, 30))
    ok('a second picture in the same second does not replace the first', existsSync(path.join(dir, 'galatrix-screenshot-20261211-142530-2.png')), readdirSync(dir).join(','))
  } finally { process.chdir(cwd) }

  // a JPEG sent for shot.png becomes shot.jpg — which must not replace a shot.jpg already there
  writeFileSync(path.join(dir, 'keep.jpg'), 'mine')
  saveImages([{ kind: 'ok', text: 'x', image: JPG_URL }], path.join(dir, 'keep.png'))
  ok('a renamed picture never overwrites a file the user did not name', readFileSync(path.join(dir, 'keep.jpg'), 'utf8') === 'mine' && existsSync(path.join(dir, 'keep-2.jpg')), readdirSync(dir).join(','))

  const bad = saveImages([{ kind: 'ok', text: 'x', image: 'data:image/png,notbase64' }])
  ok('an unreadable picture is an err line, not a crash', bad.some((l) => l.kind === 'err'))
} finally { rmSync(dir, { recursive: true, force: true }) }

// ── end to end: the built CLI, a fake relay answering like the editor ─────────────────────────────────
{
  const seen: string[] = []
  const wss = new WebSocketServer({ port: 0, path: '/cli-relay' })
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>
      if (m.type === 'hello-cli') ws.send(JSON.stringify({ type: 'paired' }))
      else if (m.type === 'cmd') {
        seen.push(String(m.line))
        ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: 'screenshot: scene view, 1×1 PNG (1 KB)', image: PNG_URL }] }))
      }
    })
  })
  await new Promise<void>((res) => wss.on('listening', () => res()))
  const PORT = (wss.address() as { port: number }).port
  const work = mkdtempSync(path.join(tmpdir(), 'galatrix-shot-e2e-'))
  try {
    const r = await new Promise<{ code: number; out: string }>((res) => {
      const p = spawn(process.execPath, [CLI, 'pair', 'GOODCODE', '--server', `http://127.0.0.1:${PORT}`, 'screenshot view.png'], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      p.stdout.on('data', (d) => { out += d })
      p.stderr.on('data', (d) => { out += d })
      p.on('close', (code) => res({ code: code ?? -1, out }))
    })
    ok('e2e: exit 0', r.code === 0, `code=${r.code} ${r.out.trim().slice(0, 80)}`)
    ok('e2e: the editor got the line without the file name', seen[0] === 'screenshot png', seen.join(' | '))
    ok('e2e: the picture is on disk', existsSync(path.join(work, 'view.png')) && readFileSync(path.join(work, 'view.png')).equals(Buffer.from(PNG_B64, 'base64')))
    ok('e2e: no base64 in the printout', !r.out.includes(PNG_B64.slice(0, 20)) && /saved → /.test(r.out), r.out.trim().slice(0, 100))
  } finally {
    wss.close()
    rmSync(work, { recursive: true, force: true })
  }
}

console.log(`\ncliScreenshot: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
