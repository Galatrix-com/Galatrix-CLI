#!/usr/bin/env node
/**
 * galatrix — drive a running Galatrix editor from your terminal.
 *
 *   1. In the editor: Editor Settings → "Expose to CLI" → Start → note the code.
 *   2. Here:  galatrix pair <CODE> [--server <url>] ["one-shot command"]
 *      or, for an AI app that speaks MCP:  galatrix mcp [CODE] [--server <url>]   (mcp.ts)
 *
 * With a one-shot command it runs it and exits; otherwise it opens a REPL. The server defaults to
 * $GALATRIX_SERVER, else the hosted editor (DEFAULT_SERVER). Commands are the same as the editor's Terminal
 * (`help` lists them).
 */
import * as readline from 'node:readline'
import { existsSync, statSync, realpathSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { connect, DEFAULT_SERVER, type ResultLine } from './session.js'
import { takeScreenshotPath, saveImages } from './screenshot.js'
import { MIME, EXT_TYPE, BINARY_TYPES, payloadLike, looksLikePath, shaderStage, readAsset, words, namesLocalFile } from './localFiles.js'
import { VERSION } from './version.js'

// Colour only on a terminal, and never with NO_COLOR set: piped output stays plain text.
const COLOR = !!process.stdout.isTTY && !process.env.NO_COLOR
const COLORS: Record<ResultLine['kind'], string> = COLOR
  ? { cmd: '\x1b[34m', out: '', err: '\x1b[31m', ok: '\x1b[32m', info: '\x1b[90m' }
  : { cmd: '', out: '', err: '', ok: '', info: '' }
const RESET = COLOR ? '\x1b[0m' : ''
/** Text from the editor (map scripts can write to its console) with control characters removed, so it cannot
 *  steer the terminal: retitle it, write the clipboard, or clear the screen. Tabs and newlines stay. */
const safeText = (t: string) => t.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
const print = (lines: ResultLine[]) => { for (const l of lines) process.stdout.write((COLORS[l.kind] || '') + safeText(l.text) + (COLORS[l.kind] ? RESET : '') + '\n') }

const IMPORT_TYPES = new Set(['model', 'texture', 'audio', 'font', 'script', 'data', 'shader'])
// Replace takes any kind the editor can replace in place — the asset already exists, so the type is only ever
// there to disambiguate a name. The JSON-shaped kinds are all .json on disk, which is why replace cannot
// simply infer `data` from the extension the way import does (see expandReplace).
const REPLACE_TYPES = new Set([...IMPORT_TYPES, 'config', 'material', 'prefab', 'uiCanvas', 'animationClip', 'sceneTemplate', 'blockGrid'])
// Typed in any case (`replace blockgrid World ./grid.json`): the editor matches the kind without case too.
const REPLACE_TYPE_LOWER = new Set([...REPLACE_TYPES].map((t) => t.toLowerCase()))
/** The word where import/replace expect a file: shaped like a path, an absolute one (`/…`, which no asset name
 *  starts with), or under the home folder (`~/…`, expanded here — a quoted path reaches us without the shell's help). */
const pathWord = (t: string | undefined): string | undefined => {
  if (!t) return undefined
  if (/^~[\\/]/.test(t)) return join(homedir(), t.slice(2))
  return looksLikePath(t) || /^\//.test(t) ? t : undefined
}

/** An asset name as the editor's command line takes it: one word. A name made from a file name gets `_` for spaces. */
const nameFrom = (path: string) => basename(path, extname(path)).replace(/\s+/g, '_')
const oneWord = (name: string) => { if (/\s/.test(name)) throw new Error(`"${name}": an asset name is one word — no spaces`); return name }

/** `import [<type>] <path> [name]` → read the LOCAL file here (only Node can; the browser editor cannot read a disk
 *  path) and rewrite the line in the editor's own form, `import <type> <name> <data>`. The type may be left out: the
 *  file extension gives it (`import ./water.frag` ≡ `import shader ./water.frag`). A path with spaces goes in "quotes".
 *  Binary assets travel as `data:<mime>;base64,…`; text assets (script, data, shader) as raw base64.
 *
 *  A line that already carries its data (the editor's form) passes through. So does one whose path word is not
 *  shaped like a path at all (`import script Foo e30=`): only a word that looks like a file is read. */
export function expandImport(line: string): string {
  const w = words(line)
  if (w[0]?.toLowerCase() !== 'import' || w.length < 2) return line
  const args = w.slice(1)
  if (args.some(payloadLike)) return line // already the editor's form
  const typed = IMPORT_TYPES.has(args[0]!.toLowerCase()) && args.length >= 2
  const [pathArg, givenName, ...extra] = typed ? args.slice(1) : args
  const path = pathWord(pathArg)
  // A file named in another word (`import texture Logo ./logo.png`) would reach the editor as the asset's data.
  if (!path) { if (namesLocalFile(line)) throw new Error('import takes [type] <path> [name] — the path comes first'); return line }
  if (extra.length) throw new Error(`import takes [type] <path> [name] — put a path with spaces in "quotes"`)
  if (!existsSync(path)) throw new Error(`"${path}" doesn't exist — nothing imported`)
  if (!statSync(path).isFile()) throw new Error(`"${path}" is not a file — nothing imported`)
  const type = typed ? args[0]!.toLowerCase() : EXT_TYPE[extname(path).toLowerCase()]
  if (!type) throw new Error(`can't infer the asset type of "${path}"${extname(path) ? ` (${extname(path)})` : ''} — pass it explicitly, e.g. \`import <model|texture|audio|font|script|data|shader> ${path}\``)
  const name = givenName ? oneWord(givenName) : nameFrom(path)
  const b64 = readAsset(path)
  if (type === 'shader') return `import shader ${name} ${b64} ${shaderStage(path)}`
  if (BINARY_TYPES.has(type)) return `import ${type} ${name} data:${MIME[extname(path).toLowerCase()] || 'application/octet-stream'};base64,${b64}`
  return `import ${type} ${name} ${b64}` // script / data: text the editor decodes from base64
}

/** The same convenience for `replace [<type>] <name> <path>`: swap an EXISTING asset's content in place, keeping its
 *  id (import adds, replace updates). Without it a script's source would have to travel as base64 on the command
 *  line, which passes the operating system's length limit at a few KB.
 *
 *  The word order follows each command: import is `<type> <path> [name]` (the name is optional), replace is
 *  `[<type>] <name> <path>` (the name says which asset to overwrite). */
export function expandReplace(line: string): string {
  const w = words(line)
  if (w[0]?.toLowerCase() !== 'replace' || w.length < 3) return line
  const args = w.slice(1)
  if (args.some((t) => payloadLike(t) || /^[{[]/.test(t))) return line // already carries its data (base64 or JSON)
  const typed = REPLACE_TYPE_LOWER.has(args[0]!.toLowerCase()) && args.length >= 3
  const [name, pathArg, ...extra] = typed ? args.slice(1) : args
  const path = pathWord(pathArg)
  if (!path) { if (namesLocalFile(line)) throw new Error('replace takes [type] <name> <path> — the name comes first'); return line }
  if (extra.length) throw new Error(`replace takes [type] <name> <path> — put a path with spaces in "quotes"`)
  if (!existsSync(path)) throw new Error(`"${path}" doesn't exist — nothing replaced`)
  if (!statSync(path).isFile()) throw new Error(`"${path}" is not a file — nothing replaced`)
  oneWord(name!)
  const ext = extname(path).toLowerCase()
  // A .json is NOT taken as `data` here, unlike import: a configuration, a material or a prefab is .json on disk
  // too. The asset exists, so the editor finds it by NAME across every kind (and asks for the type only when one
  // name exists in several) — sent without a type, that is what happens.
  const type = typed ? args[0]!.toLowerCase() : ext === '.json' ? '' : EXT_TYPE[ext]
  if (type === undefined) throw new Error(`can't infer the asset type of "${path}"${ext ? ` (${ext})` : ''} — pass it explicitly, e.g. \`replace <model|texture|audio|font|script|data|config|shader> ${name} ${path}\``)
  const b64 = readAsset(path)
  if (type === 'shader') return `replace shader ${name} ${b64} ${shaderStage(path)}`
  if (BINARY_TYPES.has(type)) return `replace ${type} ${name} data:${MIME[ext] || 'application/octet-stream'};base64,${b64}`
  return type ? `replace ${type} ${name} ${b64}` : `replace ${name} ${b64}`
}

/** Both local-file conveniences, in one call — each returns the line untouched when it is not its verb. */
export const expandLocalFiles = (line: string): string => expandReplace(expandImport(line))

/** Split a command line on TOP-LEVEL `;` — the same rules as the editor Terminal's own splitter, kept in step by
 *  hand: the CLI ships with no dependency on the editor's code.
 *  A `;` inside "quotes", [brackets]/{braces}, or a data: URL token is payload, not a chain. */
export function splitChain(line: string): string[] {
  const segs: string[] = []
  let buf = '', inStr = false, depth = 0
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inStr) { buf += c; if (c === '"' && line[i - 1] !== '\\') inStr = false; continue }
    if (c === '"') { inStr = true; buf += c; continue }
    if (c === '[' || c === '{') { depth++; buf += c; continue }
    if (c === ']' || c === '}') { depth = Math.max(0, depth - 1); buf += c; continue }
    if (c === ';' && depth === 0) {
      const tokenStart = Math.max(buf.lastIndexOf(' '), buf.lastIndexOf('\t')) + 1
      if (buf.slice(tokenStart).startsWith('data:')) { buf += c; continue }
      const t = buf.trim(); if (t) segs.push(t); buf = ''; continue
    }
    buf += c
  }
  const t = buf.trim(); if (t) segs.push(t)
  return segs
}

/** A full input line → the message(s) to send: one per `;` segment, each with local files expanded.
 *
 *  The chain must split HERE, and the segments must travel SEPARATELY. Split here, because expandImport /
 *  expandReplace match a whole single command — an unsplit chain expands nothing, and the raw local paths
 *  reach the editor, which stores the path as an asset NAME and the name token as its data. Separately,
 *  because the editor takes a line starting with `import` verbatim —
 *  never `;`-split — so a chain re-joined after expansion would run its first import with the rest of the
 *  chain glued on as arguments. run/do/ai lines pass through whole for the same verbatim reason: their
 *  payload may itself contain `;`. */
export function expandChain(line: string): string[] {
  const first = line.split(/\s+/)[0]?.toLowerCase()
  if (first === 'run' || first === 'do' || first === 'ai') return [line]
  return splitChain(line).map(expandLocalFiles)
}

/** A command the editor never answers (its tab closed mid-command) must not hold the terminal forever. Long enough
 *  for a build or a big schematic import. */
const COMMAND_TIMEOUT_MS = 10 * 60_000

/** Send one message and return what to print: pictures saved to files on the way. */
async function sendLine(session: { send(line: string): Promise<ResultLine[]> }, msg: string): Promise<ResultLine[]> {
  const { line, out } = takeScreenshotPath(msg)
  let timer: ReturnType<typeof setTimeout> | undefined
  const lines = await Promise.race([
    session.send(line),
    new Promise<ResultLine[]>((res) => { timer = setTimeout(() => res([{ kind: 'err', text: `no answer from the editor in ${COMMAND_TIMEOUT_MS / 60_000} minutes — it may still be running there; check before sending it again` }]), COMMAND_TIMEOUT_MS) }),
  ]).finally(() => clearTimeout(timer))
  return saveImages(lines, out)
}

const USAGE = [
  `galatrix ${VERSION} — drive a running Galatrix editor`,
  '',
  '  galatrix pair <code> [--server <url>] ["command ; command"]   a prompt, or one-shot commands',
  '  galatrix mcp [code] [--server <url>]                          an MCP server for AI apps (stdin/stdout)',
  '  galatrix --version | --help',
  '',
  '  <code>: in the editor, Editor Settings → Expose to CLI → Start.',
  '  --server <url>: the editor server. Else $GALATRIX_SERVER, else the editor at editor.galatrix.com',
  `            (${DEFAULT_SERVER}). A local development server: --server http://localhost:4005.`,
].join('\n')

/** Exit once stdout has written everything: a pipe on some systems writes asynchronously, and exiting at once can
 *  cut the last reply (an MCP response, a REPL result) off half-way. */
const exitAfterOutput = (code: number) => { process.stdout.write('', () => process.exit(code)) }

const HELP_FLAGS = new Set(['-h', '--help', 'help'])

export async function main(): Promise<void> {
  // A reader that goes away (`galatrix pair … | head -1`) is not an error to report.
  process.stdout.on('error', (e: NodeJS.ErrnoException) => { if (e.code === 'EPIPE') process.exit(0); throw e })
  const args = process.argv.slice(2)
  if (args[0] === '--version' || args[0] === '-v') { console.log(VERSION); return }
  if (HELP_FLAGS.has(args[0] ?? '') || ((args[0] === 'pair' || args[0] === 'mcp') && HELP_FLAGS.has(args[1] ?? ''))) { console.log(USAGE); return }
  // `--server <url>` or `--server=<url>` may come anywhere; every other word is positional (the code, then a
  // one-shot command).
  let server = process.env.GALATRIX_SERVER || DEFAULT_SERVER
  const positional: string[] = []
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!
    if (a === '--server') {
      const v = args[++i]
      if (!v || v.startsWith('-')) { console.error('--server needs an address, e.g. --server http://localhost:4005'); process.exit(1) }
      server = v
    } else if (a.startsWith('--server=')) server = a.slice('--server='.length)
    else positional.push(a)
  }
  if (args[0] === 'mcp') {
    // An MCP server for AI apps (mcp.ts). The code is optional here: the app's agent can ask the user for it
    // and call the `pair` tool. stdout is the protocol channel from here on — nothing else may print to it.
    // A `--flag` is never taken for the code (`galatrix mcp --help` is answered above).
    const code = positional.find((a) => !a.startsWith('-')) || process.env.GALATRIX_CODE || undefined
    const { runMcpServer } = await import('./mcp.js')
    await runMcpServer({ server, code })
    exitAfterOutput(0)
    return
  }
  const code = positional[0]
  if (args[0] !== 'pair' || !code || code.startsWith('-')) {
    console.error(USAGE)
    process.exit(1)
  }
  // Anything after the code is a one-shot command.
  const oneShot = positional.slice(1).join(' ').trim()

  let session
  try { session = await connect(server, code) } catch (e) { console.error('pairing failed:', e instanceof Error ? e.message : String(e)); process.exit(1) }

  if (oneShot) {
    // A one-shot is a scripted call, so its exit status means something (`galatrix pair … "…" && next-step`, a CI
    // step). Two failures count: a local file that cannot be used (expandImport/expandReplace throw) and the editor
    // answering with an `err` line (unknown command, bad arguments, or a connection lost before the answer).
    let failed = false
    try {
      // The whole chain expands BEFORE anything is sent — a bad path aborts with nothing half-done. Each
      // segment is its own message (expandChain says why); like the editor's own chains, a failing segment
      // doesn't stop the ones after it, it just fails the run.
      for (const msg of expandChain(oneShot)) {
        const lines = await sendLine(session, msg)
        print(lines)
        if (lines.some((l) => l.kind === 'err')) failed = true
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e))
      failed = true
    }
    // exitCode rather than exit() — let Node drain, so buffered stdout isn't truncated when piped.
    process.exitCode = failed ? 1 : 0
    session.close(); return
  }

  // Lines still queued (a piped script) never ran: that is a failed run, not a normal end.
  let queuedLines = 0
  session.onClosed((reason) => { process.stdout.write(`\n${COLORS.info}session ended (${reason})${RESET}\n`); exitAfterOutput(queuedLines > 0 ? 1 : 0) })
  // A prompt only for a person at a terminal; piped input (a script) gets the answers alone.
  const interactive = !!process.stdin.isTTY
  console.log(`${COLORS.ok}paired ✓${RESET}  — same commands as the editor Terminal ("help").${interactive ? ' Ctrl-D to quit.' : ''}`)
  const rl = readline.createInterface({ input: process.stdin, output: interactive ? process.stdout : undefined, prompt: 'galatrix> ', terminal: interactive })
  if (interactive) rl.prompt()
  // Lines run one after another, in order, and stdin closing (the end of a piped script) waits for them to finish.
  // (A closed readline must not be prompted: that throws.)
  let queue: Promise<void> = Promise.resolve()
  let inputDone = false
  rl.on('line', (line) => {
    queuedLines++
    queue = queue.then(async () => {
      const t = line.trim()
      if (t) { try { for (const msg of expandChain(t)) print(await sendLine(session, msg)) } catch (e) { console.error(e instanceof Error ? e.message : String(e)) } }
      if (interactive && !inputDone) rl.prompt()
    }).catch((e) => { console.error(e instanceof Error ? e.message : String(e)) }).finally(() => { queuedLines-- })
  })
  rl.on('close', () => { inputDone = true; void queue.then(() => { session.close(); exitAfterOutput(0) }) })
}

/** Run only as the program itself, not when imported (the tests import this file). Compared through real paths:
 *  `npm link`, a global install and npx start the program through a link, whose path is not this file's. */
const isMain = (() => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
})()
if (isMain) void main()
