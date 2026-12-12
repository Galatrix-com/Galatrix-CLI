// Local-file imports composing with `;` chains.
//
// expandImport works on one command, so a one-shot like `import audio C:\a.wav A ; import audio C:\b.wav B` has to
// be split first: unexpanded, the raw line would reach the editor, which takes an `import …` line whole — it would
// store the file path as the asset's name and the name as its data, and never run the second import. So the CLI
// splits the chain itself (the same rules as the editor Terminal), expands each segment, and sends each as its own
// message (re-joined with `;`, the editor would not split it again).
//
// These tests drive the REAL built CLI (dist/cli.js) against a fake relay that records every cmd line it
// receives, so they pin down exactly what travels on the wire.
//
// Run: npm test   (builds first — it tests dist/, not src/)
import { WebSocketServer, type WebSocket } from 'ws'
import { spawn } from 'node:child_process'
import { writeFileSync, readFileSync, rmSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitChain, expandChain, expandReplace } from '../dist/cli.js'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(cliRoot, 'dist', 'cli.js')
if (!existsSync(CLI)) { console.error(`missing ${CLI} — run "npm run build" first`); process.exit(1) }

let pass = 0, fail = 0
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log('  ✓', name, detail && `(${detail})`) }
  else { fail++; console.error('  ✗', name, detail) }
}

// ── splitter semantics, straight off the built module ─────────────────────────────────────────────────
{
  ok('splits on a top-level `;`', splitChain('spawn box A ; select A').join('|') === 'spawn box A|select A')
  ok('a `;` inside a data: URL token does not split',
    splitChain('import audio A data:audio/wav;base64,QUJD ; select B').join('|') === 'import audio A data:audio/wav;base64,QUJD|select B')
  ok('a `;` inside "quotes" does not split', splitChain('createScript S source:"a();b()"').length === 1)
  ok('a `;` inside {braces} does not split', splitChain('set A props:{x;y} ; select B').length === 2)
  ok('run/do/ai pass through whole', expandChain('run a; b').join('|') === 'run a; b')
}

// ── what replace puts on the wire for a local .json ───────────────────────────────────────────────────
// A .json is every JSON-shaped kind on disk (data, config, material, prefab…), so replace must not name
// `data` the way import infers it: the editor then looked for a DATA asset and refused the config it should
// have updated. The asset exists, so the name resolves across kinds untyped; an explicit kind still travels.
{
  const dir = mkdtempSync(path.join(tmpdir(), 'galatrix-cli-replace-'))
  const json = path.join(dir, 'items.json')
  const js = path.join(dir, 'jump.js')
  writeFileSync(json, '{"dirt":{"stack":64}}')
  writeFileSync(js, 'class A extends Behaviour {}')
  const b64 = (p: string) => Buffer.from(readFileSync(p)).toString('base64')
  try {
    ok('untyped .json replace is sent WITHOUT a kind', expandReplace(`replace Items ${json}`) === `replace Items ${b64(json)}`)
    ok('an explicit config kind travels', expandReplace(`replace config Survival ${json}`) === `replace config Survival ${b64(json)}`)
    ok('an explicit data kind travels', expandReplace(`replace data Items ${json}`) === `replace data Items ${b64(json)}`)
    // A camelCase kind typed lower (as a terminal types it) is still the kind, not the asset's name: the
    // file is read, not forwarded as a path for the editor to store.
    ok('a block grid kind typed lower reads the file', expandReplace(`replace blockgrid World ${json}`) === `replace blockgrid World ${b64(json)}`)
    ok('and typed as the editor spells it', expandReplace(`replace blockGrid World ${json}`) === `replace blockgrid World ${b64(json)}`)
    ok('a script still infers its kind', expandReplace(`replace Jump ${js}`) === `replace script Jump ${b64(js)}`)
    ok('the editor form passes through', expandReplace('replace Items QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9w') === 'replace Items QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9w')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A stand-in for the editor server's relay: pairs any code and answers every cmd `ok`, RECORDING each cmd line. */
const received: string[] = []
function startFakeRelay(): Promise<{ wss: WebSocketServer; port: number }> {
  const wss = new WebSocketServer({ port: 0, path: '/cli-relay' })
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (raw) => {
      let m: Record<string, unknown>
      try { m = JSON.parse(String(raw)) as Record<string, unknown> } catch { return }
      if (m.type === 'hello-cli') ws.send(JSON.stringify({ type: 'paired' }))
      else if (m.type === 'cmd') {
        received.push(String(m.line ?? ''))
        ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: 'did it' }] }))
      }
    })
  })
  return new Promise((res) => wss.on('listening', () => res({ wss, port: (wss.address() as { port: number }).port })))
}

function runCli(server: string, oneShot: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    const p = spawn(process.execPath, [CLI, 'pair', 'GOODCODE', '--server', server, oneShot], { cwd: cliRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('close', (code) => res({ code: code ?? -1, out, err }))
  })
}

const { wss, port } = await startFakeRelay()
const SERVER = `http://127.0.0.1:${port}`
const tmp = mkdtempSync(path.join(tmpdir(), 'galatrix-cli-chain-'))
const wavA = path.join(tmp, 'a.wav')
const wavB = path.join(tmp, 'b.wav')
writeFileSync(wavA, 'RIFFxxxxWAVE')
writeFileSync(wavB, 'RIFFyyyyWAVE')

try {
  // ── 1. two chained local-file imports → two expanded messages, both run ───────────────────────────────
  {
    received.length = 0
    const r = await runCli(SERVER, `import audio ${wavA} SndA ; import audio ${wavB} SndB`)
    ok('chained local imports → exit 0', r.code === 0, `code=${r.code}`)
    ok('each segment travels as its own message', received.length === 2, `got ${received.length}`)
    ok('1st segment expanded to the editor form', /^import audio SndA data:audio\/wav;base64,/.test(received[0] ?? ''), (received[0] ?? '').slice(0, 60))
    ok('2nd segment expanded and ran', /^import audio SndB data:audio\/wav;base64,/.test(received[1] ?? ''), (received[1] ?? '').slice(0, 60))
  }

  // ── 2. a chained import mixes with plain commands ───────────────────────────────────────────────────
  {
    received.length = 0
    const r = await runCli(SERVER, `spawn box A 0 1 0 ; import audio ${wavA} Snd ; select A`)
    ok('import mid-chain → exit 0', r.code === 0, `code=${r.code}`)
    ok('mid-chain import expanded, neighbors untouched',
      received.length === 3 && received[0] === 'spawn box A 0 1 0' && /^import audio Snd data:/.test(received[1] ?? '') && received[2] === 'select A',
      received.map((l) => l.slice(0, 30)).join(' | '))
  }

  // ── 3. an already-expanded import (data: URL carries `;`) still chains without tearing ──────────────
  {
    received.length = 0
    const r = await runCli(SERVER, 'import audio A data:audio/wav;base64,QUJD ; select B')
    ok('data: URL survives the split', r.code === 0 && received[0] === 'import audio A data:audio/wav;base64,QUJD', received[0] ?? '')
    ok('the command after it still runs', received[1] === 'select B', received[1] ?? '')
  }

  // ── 4. a MISSING local path refuses loudly, and NOTHING is sent ─────────────────────────────────────
  {
    received.length = 0
    const missing = path.join(cliRoot, 'nope-does-not-exist.wav')
    const r = await runCli(SERVER, `import audio ${missing} Boom ; spawn box A 0 1 0`)
    ok('missing local file in a chain → exit 1', r.code === 1, `code=${r.code}`)
    ok('missing local file → says which path', (r.err + r.out).includes(missing), (r.err + r.out).trim().slice(0, 80))
    ok('nothing was sent (no garbage asset)', received.length === 0, `got ${received.length}`)
  }

  // ── 5. same refusal for replace ─────────────────────────────────────────────────────────────────────
  {
    received.length = 0
    const r = await runCli(SERVER, `replace Snd ${path.join(cliRoot, 'nope-does-not-exist.wav')}`)
    ok('missing local file for replace → exit 1, nothing sent', r.code === 1 && received.length === 0, `code=${r.code} sent=${received.length}`)
  }

  // ── 6. the editor-native form (name + base64, no local file) still passes through untouched ─────────
  {
    received.length = 0
    const b64 = Buffer.from('x'.repeat(60)).toString('base64')
    const r = await runCli(SERVER, `import script jump.wav ${b64}`)
    ok('name-with-extension + payload is NOT mistaken for a path', r.code === 0 && received[0] === `import script jump.wav ${b64}`, `code=${r.code}`)
  }
  // ── quoted paths, too many words, and the editor's own form passing through ───────────────────────────
  {
    const spaced = path.join(tmp, 'my sound.wav')
    writeFileSync(spaced, 'RIFFzzzzWAVE')
    const q = expandChain(`import audio "${spaced}" Spaced`)
    ok('a quoted path with spaces is read', /^import audio Spaced data:audio\/wav;base64,/.test(q[0] ?? ''), (q[0] ?? '').slice(0, 50))
    const auto = expandChain(`import "${spaced}"`)
    ok('a name made from a file name with spaces is one word', /^import audio my_sound data:/.test(auto[0] ?? ''), (auto[0] ?? '').slice(0, 40))
    let threw = ''
    try { expandChain(`import audio ${wavA} Name extra`) } catch (e) { threw = String(e) }
    ok('extra words after [type] <path> [name] are refused, not sent with the raw path', /put a path with spaces in "quotes"/.test(threw), threw)
    let misplaced = ''
    try { expandChain(`import texture Logo ${wavA}`) } catch (e) { misplaced = String(e) }
    ok('a path in the name slot is refused (it would be sent as the data)', /the path comes first/.test(misplaced), misplaced)
    let folder = ''
    try { expandChain(`import audio "${tmp}${path.sep}" Snd`) } catch (e) { folder = String(e) }
    ok('a folder is "not a file", not "doesn\'t exist"', /is not a file/.test(folder), folder)
    const cwd = process.cwd()
    process.chdir(tmp)
    try {
      writeFileSync(path.join(tmp, 'Foo'), 'not this')
      ok('the editor\'s own form passes through, even with a file of that name here', expandChain('import script Foo e30=')[0] === 'import script Foo e30=')
    } finally { process.chdir(cwd) }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
  wss.close()
}

console.log(`\ncliChainImport: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
