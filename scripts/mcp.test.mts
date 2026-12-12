// `galatrix mcp`: the BUILT CLI as an MCP server, driven over stdin/stdout the way an AI app drives it, against a
// fake relay that answers like the editor. Covers the handshake, the tool list, each tool's command line, the
// picture as image content, the publish refusal (nothing reaches the editor), and pairing again after a drop.
//
// Run: npm test   (builds first — it tests dist/, not src/)
import { WebSocketServer, type WebSocket } from 'ws'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import * as readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(cliRoot, 'dist', 'cli.js')
if (!existsSync(CLI)) { console.error(`missing ${CLI} — run "npm run build" first`); process.exit(1) }

let pass = 0, fail = 0
const ok = (name: string, cond: boolean, detail = '') => {
  if (cond) { pass++; console.log('  ✓', name, detail && `(${detail})`) }
  else { fail++; console.error('  ✗', name, detail) }
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

// ── a fake relay that answers like the editor ─────────────────────────────────────────────────────────
const seen: string[] = []
let pairs = 0
let hellos = 0
const sockets = new Set<WebSocket>()
const wss = new WebSocketServer({ port: 0, path: '/cli-relay' })
wss.on('connection', (ws: WebSocket) => {
  sockets.add(ws)
  ws.on('close', () => sockets.delete(ws))
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as Record<string, unknown>
    if (m.type === 'hello-cli') {
      hellos++
      if (m.code === 'BADCODE') ws.send(JSON.stringify({ type: 'error', error: 'bad_code' }))
      else { pairs++; ws.send(JSON.stringify({ type: 'paired' })) }
      return
    }
    if (m.type !== 'cmd') return
    const line = String(m.line)
    seen.push(line)
    if (line === 'command-that-hangs') return // never answered: the editor's tab closed mid-command
    const lines =
      line === 'scene' ? [{ kind: 'out', text: 'map "Test Map" — 4 entities' }]
      : line.startsWith('screenshot svg') ? [{ kind: 'ok', text: 'odd picture', image: 'data:image/svg+xml;base64,PHN2Zz4=' }]
      : line.startsWith('screenshot') ? [{ kind: 'ok', text: 'screenshot: scene view, 1×1 PNG (1 KB)', image: `data:image/png;base64,${PNG_B64}` }]
      : line.startsWith('getscript Sheet') ? [{ kind: 'out', text: 'Script "Sheet" is an Event Sheet — to change it, saveEventSheet with the name "Sheet" and the whole edited sheet (createScript cannot edit it). Its sheet:\n{"events":[]}' }]
      : line.startsWith('getscript Client') ? [{ kind: 'out', text: 'Script "Client" (runs on the client):\nclass Client {}' }]
      : line.startsWith('getscript Long') ? [{ kind: 'out', text: 'Script "Long", lines 1-2 of 90:\nconst A = 1\nconst B = 2\n…lines 3-90 not shown' }]
      : line.startsWith('getscript') ? [{ kind: 'out', text: 'Script "Mover":\nconst SPEED = 2\nclass Mover {}' }]
      : line === 'endwindow' ? (setTimeout(() => ws.send(JSON.stringify({ type: 'closed', reason: 'stopped' })), 20), [{ kind: 'ok', text: 'bye' }])
      : line === 'actions' ? Array.from({ length: 3000 }, (_, i) => ({ kind: 'out', text: i === 2500 ? '- { "op":"attachScript", "script":string }' : `catalog line ${i} ${'x'.repeat(40)}` }))
      : line === 'console warn' ? [{ kind: 'err', text: 'the editor is not connected right now' }]
      : line.startsWith('console') ? [{ kind: 'err', text: '[error] [Script:Box] boom' }, { kind: 'info', text: '— 1 entries (1 error, 0 warn)' }]
      : line === 'slow' ? (setTimeout(() => ws.send(JSON.stringify({ type: 'result', id: m.id, lines: [{ kind: 'ok', text: 'slow done' }] })), 400), null)
      : line.startsWith('run [{"op":"partial"') ? [{ kind: 'ok', text: '✓ Spawn A (box)' }, { kind: 'err', text: '✗ modify: no entity "Nope"' }]
      : line.startsWith('boom') ? [{ kind: 'err', text: 'unknown command "boom"' }]
      : [{ kind: 'ok', text: `did: ${line.slice(0, 60)}` }]
    if (lines) ws.send(JSON.stringify({ type: 'result', id: m.id, lines }))
  })
})
await new Promise<void>((res) => wss.on('listening', () => res()))
const PORT = (wss.address() as { port: number }).port

// ── the server, driven like an AI app drives it ───────────────────────────────────────────────────────
const proc = spawn(process.execPath, [CLI, 'mcp', '--server', `http://127.0.0.1:${PORT}`], { stdio: ['pipe', 'pipe', 'pipe'] })
let stderr = ''
proc.stderr.on('data', (d) => { stderr += d })
const stdoutLines: string[] = []
const waiting = new Map<number, (m: Record<string, unknown>) => void>()
const rl = readline.createInterface({ input: proc.stdout })
rl.on('line', (l) => {
  stdoutLines.push(l)
  try { const m = JSON.parse(l) as Record<string, unknown>; waiting.get(m.id as number)?.(m) } catch { /* counted below */ }
})
let nextId = 1
const rpc = (method: string, params: unknown = {}) => new Promise<Record<string, unknown>>((res) => {
  const id = nextId++
  waiting.set(id, res)
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})
type ToolResult = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }
const call = async (name: string, args: Record<string, unknown> = {}) => (await rpc('tools/call', { name, arguments: args })).result as ToolResult
const text = (r: ToolResult) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')

try {
  // handshake
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  const ir = init.result as Record<string, any>
  ok('initialize: the asked version is kept', ir.protocolVersion === '2025-06-18', ir.protocolVersion)
  ok('initialize: tools capability + instructions', !!ir.capabilities?.tools && /pair/.test(ir.instructions), ir.serverInfo?.name)
  const odd = (await rpc('initialize', { protocolVersion: '1999-01-01' })).result as Record<string, any>
  ok('initialize: an unknown version gets the newest', odd.protocolVersion === '2025-11-25', odd.protocolVersion)
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  ok('ping answers', JSON.stringify((await rpc('ping')).result) === '{}')
  ok('unknown method → -32601', ((await rpc('nope/nope')).error as any)?.code === -32601)

  // tool list
  const tools = ((await rpc('tools/list')).result as any).tools as Array<Record<string, any>>
  const names = tools.map((t) => t.name)
  ok('tools/list: the 17 tools', names.length === 17 && ['list', 'camera'].every((n) => names.includes(n)) && ['pair', 'scene', 'run', 'screenshot', 'command', 'replace_script'].every((n) => names.includes(n)), names.join(','))
  ok('every tool has an object schema', tools.every((t) => t.inputSchema?.type === 'object'))
  ok('reads are marked read-only, command destructive', tools.find((t) => t.name === 'scene')!.annotations.readOnlyHint === true && tools.find((t) => t.name === 'command')!.annotations.destructiveHint === true)
  ok('edit tools are not marked additive-only (run deletes, set overwrites)', ['run', 'set', 'replace_script', 'undo'].every((n) => tools.find((t) => t.name === n)!.annotations.destructiveHint === true))
  const unknown = await rpc('tools/call', { name: 'nope', arguments: {} })
  ok('an unknown tool is JSON-RPC error -32602', (unknown.error as any)?.code === -32602, JSON.stringify(unknown).slice(0, 80))

  // before pairing
  const early = await call('scene')
  ok('a tool before `pair` says to pair', early.isError === true && /pair/.test(text(early)), text(early).slice(0, 60))
  const bad = await call('pair', { code: 'BADCODE' })
  ok('a rejected code is an error with the reason', bad.isError === true && /not recognized/.test(text(bad)), text(bad).slice(0, 70))
  const hellosNow = hellos
  const afterBad = await call('scene')
  ok('a rejected code is not tried again on every call', afterBad.isError === true && hellos === hellosNow && /ask the user/.test(text(afterBad)), text(afterBad).slice(0, 80))

  // pairing
  const paired = await call('pair', { code: 'GOODCODE' })
  ok('pair → paired, with the open scene', !paired.isError && /paired/.test(text(paired)) && /Test Map/.test(text(paired)), text(paired).slice(0, 60))

  // each tool's line
  seen.length = 0
  await call('find', { query: 'Rifle*' })
  await call('inspect', { name: 'My Build' })
  await call('get', { path: 'Wall.position' })
  await call('set', { path: 'Wall.color', value: '#ff0000' })
  await call('console', { filter: 'errors', count: 5 })
  await call('playtest', { action: 'state' })
  await call('help', { topic: 'commands' })
  await call('run', { actions: [{ op: 'spawn', kind: 'box', name: 'A' }, { op: 'modify', name: 'A', color: '#00ff00' }] })
  await call('undo', { steps: 2 })
  ok('find', seen[0] === 'find Rifle*', seen[0])
  ok('inspect sends a name with a space as is (the editor reads the rest of the line)', seen[1] === 'inspect My Build', seen[1])
  ok('get', seen[2] === 'get Wall.position', seen[2])
  ok('set sends the value as JSON', seen[3] === 'set Wall.color = "#ff0000"', seen[3])
  ok('console', seen[4] === 'console errors 5', seen[4])
  const logRead = await call('console', { filter: 'errors' })
  ok('a console holding errors is still a successful read', logRead.isError !== true && /Script:Box/.test(text(logRead)), text(logRead).slice(0, 50))
  const logDown = await call('console', { filter: 'warnings' })
  ok('…but a transport error while reading it is a failed call', logDown.isError === true, text(logDown))
  ok('playtest state → playstate', seen[5] === 'playstate', seen[5])
  ok('help commands → help', seen[6] === 'help', seen[6])
  ok('run sends the list as one JSON line', seen[7] === 'run [{"op":"spawn","kind":"box","name":"A"},{"op":"modify","name":"A","color":"#00ff00"}]', seen[7])
  ok('undo 2 → one chained line, split by the editor', seen[8] === 'undo ; undo', seen.slice(8).join('|'))

  // help: pages and search, each well under an app's result limit
  const page1 = text(await call('help', { topic: 'actions' }))
  ok('help actions: page 1 of several, under 45K chars', /— page 1 of \d+ · next: page 2/.test(page1) && page1.length < 45_000, `${page1.length} chars`)
  const pLast = text(await call('help', { topic: 'actions', page: 99 }))
  ok('help: a page past the end gives the last page', /— page (\d+) of \1$/.test(pLast), pLast.slice(-30))
  const hit = text(await call('help', { topic: 'actions', search: 'ATTACHSCRIPT' }))
  ok('help search: the hit with its context, any case', hit.includes('"op":"attachScript"') && hit.includes('catalog line 2497') && !hit.includes('catalog line 2000'), hit.slice(0, 80))
  const miss = text(await call('help', { topic: 'actions', search: 'zzzz' }))
  ok('help search: a miss says so', /nothing mentions "zzzz"/.test(miss))

  // get_script → replace_script round trip
  const src = await call('get_script', { name: 'Mover', from_line: 1, lines: 40 })
  ok('get_script sends the range', seen.at(-1) === 'getscript Mover fromLine:1 lines:40', seen.at(-1))
  ok('get_script drops the label, keeps code before the class', text(src) === 'const SPEED = 2\nclass Mover {}', JSON.stringify(text(src)))
  const sheet = await call('get_script', { name: 'Sheet' })
  ok('an Event Sheet keeps its notice (how to edit it)', /is an Event Sheet/.test(text(sheet)), text(sheet).slice(0, 50))
  const client = await call('get_script', { name: 'Client' })
  ok('a client script\'s label is stripped too', text(client) === 'class Client {}', JSON.stringify(text(client)))
  const part = await call('get_script', { name: 'Long', from_line: 1, lines: 2 })
  ok('a part of a script keeps its label (where it sits, that more follows)', text(part).startsWith('Script "Long", lines 1-2 of 90:'), text(part).slice(0, 40))
  await call('replace_script', { name: 'Mover', source: 'const SPEED = 3\nclass Mover {}' })
  const sent = seen.at(-1)!
  ok('replace_script sends base64 of the source', sent.startsWith('replace script Mover ') && Buffer.from(sent.split(' ')[3]!, 'base64').toString('utf8') === 'const SPEED = 3\nclass Mover {}')
  const spaced = await call('replace_script', { name: 'My Script', source: 'x' })
  ok('a script name with a space is refused here, clearly', spaced.isError === true && /without spaces/.test(text(spaced)))

  // screenshot → image content, and nothing written to disk (it is marked read-only)
  {
    const shot = await call('screenshot', { view: 'game', width: 640, format: 'png' })
    ok('screenshot line', seen.at(-1) === 'screenshot game 640 png', seen.at(-1))
    const img = shot.content.find((c) => c.type === 'image')
    ok('the picture comes back as image content', img?.mimeType === 'image/png' && img?.data === PNG_B64)
    ok('…with no base64 in the text, and no file saved', !text(shot).includes(PNG_B64.slice(0, 16)) && !/saved →/.test(text(shot)), text(shot).slice(0, 80))
    const odd = await call('command', { line: 'screenshot svg' })
    ok('only png/jpeg/webp pictures are passed on to the app', !odd.content.some((c) => c.type === 'image'))
    ok('screenshot takes no save_to', !('save_to' in (tools.find((t) => t.name === 'screenshot')!.inputSchema.properties)))
  }

  // publish is refused and never reaches the editor
  const before = seen.length
  const p1 = await call('command', { line: 'publish My Game | great' })
  const p2 = await call('command', { line: 'scene ; publish My Game' })
  const p3 = await call('command', { line: 'ai build a castle' })
  // The editor does not close a string at \" — a copy of its quote rules would see one `find` here; it runs publish.
  const p4 = await call('command', { line: 'find "a\\"" ; publish X' })
  const p5 = await call('find', { query: 'x"" ; PUBLISH Y' })
  const p6 = await call('set', { path: 'Wall.name ; publish Z', value: 1 })
  const p7 = await call('command', { line: 'publish;scene' })
  ok('publish with no space before ; is refused', p7.isError === true, text(p7).slice(0, 40))
  // `run;publish` is not a run line to the editor (first word up to whitespace): it splits it and publishes
  const p8 = await call('command', { line: 'run;publish My Map' })
  const p9 = await call('command', { line: 'do;publish X' })
  ok('run;publish and do;publish are refused', p8.isError === true && p9.isError === true, text(p8).slice(0, 40))
  ok('publish after an escaped quote refused', p4.isError === true, text(p4).slice(0, 60))
  ok('publish through a find query refused (any case)', p5.isError === true)
  ok('publish through a set path refused', p6.isError === true)
  ok('publish refused', p1.isError === true && /user publishes/.test(text(p1)))
  ok('publish refused inside a chain', p2.isError === true)
  ok('ai refused', p3.isError === true)
  // a read-only tool must not carry a write: `;` would chain a second command
  const r1 = await call('find', { query: 'Wall ; delete Wall' })
  const r2 = await call('inspect', { name: 'Wall;undo' })
  const r3 = await call('screenshot', { format: 'png ; delete Wall' })
  const r4 = await call('get_script', { name: 'A;delete B' })
  const r5 = await call('playtest', { action: 'play ; delete Wall' })
  ok('`;` in a read tool argument is refused', [r1, r2, r4].every((r) => r.isError === true && /cannot contain ";"/.test(text(r))), text(r1))
  ok('enum arguments are checked here', r3.isError === true && /format must be one of/.test(text(r3)) && r5.isError === true, text(r3))
  ok('none of them reached the editor', seen.length === before, seen.slice(before).join('|'))
  const noValue = await call('set', { path: 'Wall.color' })
  ok('set with no value is refused here', noValue.isError === true && seen.length === before)
  ok('run takes a list (a plain schema every app accepts)', tools.find((t) => t.name === 'run')!.inputSchema.properties.actions.type === 'array')
  await call('run', { actions: { op: 'spawn', kind: 'box', name: 'Solo' } })
  ok('…and still takes a single op', seen.at(-1) === 'run {"op":"spawn","kind":"box","name":"Solo"}', seen.at(-1))
  await call('command', { line: 'run {"op":"spawn","name":"publish"}' })
  ok('the word publish inside run JSON is not a command', seen.at(-1)!.startsWith('run {'), seen.at(-1))

  // an editor error comes back as isError
  const boom = await call('command', { line: 'boom' })
  ok('an err line → isError', boom.isError === true && /error: unknown command/.test(text(boom)), text(boom))

  // the session drops (relay restart, network): the next call pairs again with the same code
  const pairsBefore = pairs
  for (const s of sockets) s.terminate()
  await new Promise((r) => setTimeout(r, 300))
  const again = await call('scene')
  ok('after a drop the next call pairs again by itself', !again.isError && pairs === pairsBefore + 1 && /Test Map/.test(text(again)), `pairs ${pairsBefore}→${pairs}`)

  // null = not given (some apps send it for optional arguments)
  {
    const n = await call('screenshot', { view: null, format: null, width: null })
    ok('null arguments count as not given (a light JPEG by default)', !n.isError && seen.at(-1) === 'screenshot scene jpg', `${seen.at(-1)} ${text(n).slice(0, 40)}`)
    await call('screenshot', { full: true })
    ok('full: true is passed on', seen.at(-1) === 'screenshot scene full jpg', seen.at(-1))
    ok('width is a plain number in the schema (every app accepts it)', tools.find((t) => t.name === 'screenshot')!.inputSchema.properties.width.type === 'number')
    const before = seen.length
    const bad = await Promise.all([call('screenshot', { width: 'wide' }), call('screenshot', { width: 0 }), call('screenshot', { width: -5 })])
    ok('a width that is not 16–8192 or "full" is refused (it used to become 16 px)', bad.every((r) => r.isError === true && /16–8192/.test(text(r))) && seen.length === before)
  }

  // list + camera: reading and framing without the destructive `command`
  {
    await call('list', {}); const l1 = seen.at(-1)
    await call('list', { what: 'assets' }); const l2 = seen.at(-1)
    await call('list', { what: 'maps' }); const l3 = seen.at(-1)
    ok('list → ls entities / listassets / map list', l1 === 'ls entities' && l2 === 'listassets' && l3 === 'map list', `${l1} | ${l2} | ${l3}`)
    ok('list is read-only, camera is not destructive', tools.find((t) => t.name === 'list')!.annotations.readOnlyHint === true && tools.find((t) => t.name === 'camera')!.annotations.destructiveHint === false)
    await call('camera', { view: 'iso', focus: 'Goal Pad' })
    ok('camera → view ; focus', seen.at(-1) === 'view iso ; focus Goal Pad', seen.at(-1))
    const none = await call('camera', {})
    const badView = await call('camera', { view: 'sideways' })
    ok('camera with nothing, or an unknown view, is refused', none.isError === true && badView.isError === true)
  }

  // this server reads no files: a path in an import is refused instead of becoming an empty asset
  {
    const before = seen.length
    const imp = await call('command', { line: 'import texture Logo ./logo.png' })
    const rep2 = await call('command', { line: 'replace Logo C:/art/logo.png' })
    ok('import / replace with a local path is refused, and says how to do it', imp.isError === true && /galatrix pair/.test(text(imp)) && rep2.isError === true && seen.length === before, text(imp).slice(0, 60))
    const chained = await call('command', { line: 'select A ; import texture Logo ./logo.png' })
    const chained2 = await call('command', { line: 'scene;replace Mover ./Mover.js' })
    const lastWord = await call('command', { line: 'import texture Logo logo.png' })
    const cliOrder = await call('command', { line: 'import texture logo.png Logo' })
    const cliOrder2 = await call('command', { line: 'import model tree.glb Tree' })
    ok('the CLI\'s path-then-name order is refused for binary kinds', cliOrder.isError === true && cliOrder2.isError === true)
    ok('…also after a `;`, and a file name where the data goes', chained.isError === true && chained2.isError === true && lastWord.isError === true && seen.length === before)
    const legit = ['import texture Logo data:image/png;base64,AAAA', 'import script Foo.js Y29uc3QgYT0x', 'import data config.json e30=',
      'replace data Items {icon: sword.png }', 'replace blockgrid World {"atlas":"tiles/a.png"}', 'import texture Logo.png data:image/png;base64,AAAA',
      'run [{"op":"spawn","name":"a; import texture X logo.png"}]']
    const legitR = await Promise.all(legit.map((line) => call('command', { line })))
    ok('…while lines carrying their data go through (no false refusal)', legitR.every((r) => !/does not read files/.test(text(r))), legitR.map((r) => r.isError ? text(r).slice(0, 30) : 'ok').join(' | '))
  }

  // a partly applied list says which parts landed
  {
    const part = await call('run', { actions: [{ op: 'partial' }] })
    ok('a partly applied result says the ✓ parts landed', part.isError === true && /do not send them again/.test(text(part)), text(part).slice(-70))
  }

  // the app cancels a call: no answer is written for it
  {
    const id = 9001
    let answered = false
    waiting.set(id, () => { answered = true })
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'command', arguments: { line: 'slow' } } }) + '\n')
    await new Promise((r) => setTimeout(r, 100))
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user' } }) + '\n')
    await new Promise((r) => setTimeout(r, 700))
    ok('a cancelled call gets no answer', !answered)
    const after = await call('scene')
    ok('…and the next call works', !after.isError)
    // a cancel for a call that already finished is ignored: the same id answered later must not be swallowed
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9002 } }) + '\n')
    await new Promise((r) => setTimeout(r, 50))
    const again = await new Promise<Record<string, unknown> | null>((res) => { waiting.set(9002, res); setTimeout(() => res(null), 1500); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 9002, method: 'tools/call', params: { name: 'scene', arguments: {} } }) + '\n') })
    ok('a cancel for no running call is not kept for later', again !== null)
  }

  // a line over the relay's 4 MB is refused here, and the connection survives it
  {
    const pairsNow = pairs
    const big = await call('command', { line: 'note ' + 'x'.repeat(4_300_000) })
    ok('a 4.3 MB line is refused before it is sent', big.isError === true && /4 MB message cap/.test(text(big)), text(big).slice(0, 80))
    const after = await call('scene')
    ok('…and the next call works on the same connection', !after.isError && pairs === pairsNow)
  }

  // a call waiting on the editor is answered when its session is replaced (it used to wait forever)
  {
    const hanging = call('command', { line: 'command-that-hangs' })
    await new Promise((r) => setTimeout(r, 200))
    await call('pair', { code: 'OTHERCODE' })
    const r = await Promise.race([hanging, new Promise<null>((res) => setTimeout(() => res(null), 3000))])
    ok('a call in flight gets an answer when the session closes under it', r !== null && r.isError === true && /closed before a result/.test(text(r)), r ? text(r) : 'still waiting after 3 s')
  }

  // JSON-RPC batches (older protocol versions) get one array back; notifications in it get nothing
  {
    const got = new Promise<unknown>((res) => { const on = (l: string) => { if (l.startsWith('[')) { res(JSON.parse(l)); rl.off('line', on) } }; rl.on('line', on) })
    proc.stdin.write(JSON.stringify([{ jsonrpc: '2.0', id: 901, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 902, method: 'tools/list' }]) + '\n')
    const arr = await got as Array<Record<string, unknown>>
    ok('a batch is answered with one array of its responses', Array.isArray(arr) && arr.length === 2 && arr[0]!.id === 901 && arr[1]!.id === 902, JSON.stringify(arr).slice(0, 60))
  }

  // the relay ends the window (Stop / time up): the code is spent — no pairing again with it
  {
    await call('command', { line: 'endwindow' })
    await new Promise((r) => setTimeout(r, 300))
    const pairsNow = pairs
    const after = await call('scene')
    ok('after the window ends, a call says so and does not pair again', after.isError === true && /last pairing ended \(stopped\)/.test(text(after)) && pairs === pairsNow, text(after).slice(0, 80))
    const re = await call('pair', { code: 'GOODCODE' })
    ok('…and a new `pair` works', !re.isError && pairs === pairsNow + 1, text(re).slice(0, 30))
  }

  ok('stdout carries JSON-RPC only', stdoutLines.every((l) => { try { const m = JSON.parse(l) as any; return Array.isArray(m) ? m.every((x: any) => x.jsonrpc === '2.0') : m.jsonrpc === '2.0' } catch { return false } }), `${stdoutLines.length} lines`)
} finally {
  proc.stdin.end()
  await new Promise((r) => proc.on('close', r))
  wss.close()
}
ok('closing stdin ends the server', proc.exitCode === 0, `exit ${proc.exitCode}`)
if (fail) console.error(stderr)

console.log(`\ncliMcp: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
