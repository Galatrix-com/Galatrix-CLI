#!/usr/bin/env node
/**
 * galatrix — drive a running Galatrix editor from your terminal (docs/CLI-BRIDGE-PLAN.md).
 *
 *   1. In the editor: Settings → "Expose to CLI" → Start → note the one-time code.
 *   2. Here:  galatrix pair <CODE> [--server <url>] ["one-shot command"]
 *      or, for an AI app that speaks MCP:  galatrix mcp [CODE] [--server <url>]   (mcp.ts)
 *
 * With a one-shot command it runs it and exits; otherwise it opens a REPL. The server defaults to
 * $GALATRIX_SERVER or http://localhost:4005. Commands are the same as the editor's Terminal (`help` lists them).
 */
import * as readline from 'node:readline'
import { existsSync, statSync, readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connect, type ResultLine } from './session.js'
import { takeScreenshotPath, saveImages } from './screenshot.js'
import { MIME, EXT_TYPE, payloadLike, looksLikePath } from './localFiles.js'

export { takeScreenshotPath, saveImages }

const COLORS: Record<ResultLine['kind'], string> = { cmd: '\x1b[34m', out: '', err: '\x1b[31m', ok: '\x1b[32m', info: '\x1b[90m' }
const RESET = '\x1b[0m'
const print = (lines: ResultLine[]) => { for (const l of lines) process.stdout.write((COLORS[l.kind] || '') + l.text + (COLORS[l.kind] ? RESET : '') + '\n') }

// The relay caps a message at 4 MB (relay.ts). base64 inflates ~1.37×, so keep the raw file under ~2.9 MB —
// one message per asset, by design (no chunking).
const MAX_IMPORT_BYTES = 2_900_000

const IMPORT_TYPES = new Set(['model', 'texture', 'audio', 'font', 'script', 'data', 'shader'])
// Replace takes any kind the editor can replace in place — the asset already exists, so the type is only ever
// there to disambiguate a name. The JSON-shaped kinds are all .json on disk, which is why replace cannot
// simply infer `data` from the extension the way import does (see expandReplace).
const REPLACE_TYPES = new Set([...IMPORT_TYPES, 'config', 'material', 'prefab', 'uiCanvas', 'animationClip', 'sceneTemplate', 'blockGrid'])
// Typed in any case (`replace blockgrid World ./grid.json`): the editor matches the kind without case too.
const REPLACE_TYPE_LOWER = new Set([...REPLACE_TYPES].map((t) => t.toLowerCase()))
const BINARY_TYPES = new Set(['model', 'texture', 'audio', 'font'])
/** `import [<type>] <path> [name]` → read the LOCAL file here (only Node can; the browser editor can't touch a
 *  disk path) and rewrite for the editor. The TYPE is OPTIONAL — omit it and it's inferred from the file
 *  extension (`import ./water.frag` ≡ `import shader ./water.frag`, `import ./tree.glb` ≡ `import model …`).
 *  Binary assets → `data:<mime>;base64,…`, text assets (script/data/shader) → raw base64 (the editor decodes to
 *  UTF-8). Any line that doesn't resolve to a local file passes through unchanged. */
export function expandImport(line: string): string {
  const m = line.match(/^\s*import\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?\s*$/i)
  if (!m) return line
  const [, a, b, c] = m
  // Explicit `import <type> <path> [name]` when the 1st token is a known type AND a path follows; otherwise the
  // 1st token IS the path (generic `import <path> [name]`, type inferred from the extension below).
  let type: string | undefined = IMPORT_TYPES.has(a!.toLowerCase()) && b ? a!.toLowerCase() : undefined
  const path = type ? b! : a!
  const givenName = type ? c : b
  if (!existsSync(path) || !statSync(path).isFile()) {
    // Not a local file — usually the line is already the editor form `import <type> <name> <data>`. But a
    // token that can only have meant a path, with no data payload anywhere, is a typo'd/missing file:
    // forwarded, the editor stores the path as the asset NAME and the name token as its data.
    if (looksLikePath(path) && ![a, b, c].some(payloadLike)) throw new Error(`"${path}" doesn't exist — nothing imported`)
    return line
  }
  if (!type) {
    type = EXT_TYPE[extname(path).toLowerCase()]
    if (!type) throw new Error(`can't infer the asset type of "${path}"${extname(path) ? ` (${extname(path)})` : ''} — pass it explicitly, e.g. \`import <model|texture|audio|font|script|data|shader> ${path}\``)
  }
  const size = statSync(path).size
  if (size > MAX_IMPORT_BYTES) throw new Error(`"${path}" is ${(size / 1024).toFixed(0)} KB — over the ~${Math.floor(MAX_IMPORT_BYTES / 1024)} KB limit (small assets only; the CLI relay caps messages at 4 MB)`)
  const name = givenName || basename(path, extname(path))
  const b64 = readFileSync(path).toString('base64')
  // script/data are TEXT — the editor decodes raw base64 to UTF-8; the others need the right MIME to decode.
  if (type === 'script' || type === 'data') return `import ${type} ${name} ${b64}`
  // A shader file is GLSL text (one stage). Extension picks the stage: .vert/.vs → vertex, else fragment.
  if (type === 'shader') {
    const ext = extname(path).toLowerCase()
    const stage = ext === '.vert' || ext === '.vs' || ext === '.glslv' ? 'vertex' : 'fragment'
    return `import shader ${name} ${b64} ${stage}`
  }
  return `import ${type} ${name} data:${MIME[extname(path).toLowerCase()] || 'application/octet-stream'};base64,${b64}`
}

/** The same local-file convenience for `replace [type] <name> <path>` — swap an EXISTING asset's content
 *  in place, keeping its id (import ADDS, replace UPDATES).
 *
 *  Without it, replace is unusable from a terminal for anything but a toy: the base64 has to travel on the
 *  command line, and a 15 KB script is past the OS argument limit before it is ever sent ("The command
 *  line is too long"). `import` grew this and `replace` did not, which made editing a map's existing
 *  script over the CLI a dead end — the one operation you most want when a live map has a bug.
 *
 *  Arg order differs from import on purpose, matching each command: import is `<type> <path> [name]`
 *  (the name is optional, taken from the filename), replace is `[type] <name> <content>` (the name is
 *  required — it is which asset to overwrite). */
export function expandReplace(line: string): string {
  const m = line.match(/^\s*replace\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?\s*$/i)
  if (!m) return line
  const [, a, b, c] = m
  // `replace <type> <name> <path>` when the 1st token names a type and all three are present; otherwise
  // `replace <name> <path>`, with the type inferred from the extension.
  const typed = REPLACE_TYPE_LOWER.has(a!.toLowerCase()) && !!b && !!c
  const name = typed ? b! : a!
  const path = typed ? c! : b
  if (!path || !existsSync(path) || !statSync(path).isFile()) {
    // Same refusal as expandImport: a path-shaped token that resolves to nothing, with no payload in the
    // line, is a missing file — not the editor form `replace <name> <b64>`.
    if (path && looksLikePath(path) && ![a, b, c].some(payloadLike)) throw new Error(`"${path}" doesn't exist — nothing replaced`)
    return line
  }
  const ext = extname(path).toLowerCase()
  // A .json is NOT inferred as `data` here, unlike import: a Configuration, a material or a prefab is .json
  // on disk too, and naming `data` made the editor look for a data asset of that name and refuse the config
  // it should have updated. The asset exists, so the editor resolves the NAME across every kind on its own
  // (and asks for the type only when one name exists in several) — sent untyped, that is what happens.
  const type = typed ? a!.toLowerCase() : ext === '.json' ? '' : EXT_TYPE[ext]
  if (type === undefined) throw new Error(`can't infer the asset type of "${path}"${ext ? ` (${ext})` : ''} — pass it explicitly, e.g. \`replace <model|texture|audio|font|script|data|config|shader> ${name} ${path}\``)
  const size = statSync(path).size
  if (size > MAX_IMPORT_BYTES) throw new Error(`"${path}" is ${(size / 1024).toFixed(0)} KB — over the ~${Math.floor(MAX_IMPORT_BYTES / 1024)} KB limit (the CLI relay caps messages at 4 MB)`)
  const b64 = readFileSync(path).toString('base64')
  if (type === 'shader') {
    const stage = ext === '.vert' || ext === '.vs' || ext === '.glslv' ? 'vertex' : 'fragment'
    return `replace shader ${name} ${b64} ${stage}`
  }
  // Same encoding split as import: binary kinds need their MIME to decode; everything else is TEXT that the
  // editor decodes from raw base64 to UTF-8 (script source, or the JSON of data/config/material/…).
  if (BINARY_TYPES.has(type)) return `replace ${type} ${name} data:${MIME[ext] || 'application/octet-stream'};base64,${b64}`
  return type ? `replace ${type} ${name} ${b64}` : `replace ${name} ${b64}`
}

/** Both local-file conveniences, in one call — each returns the line untouched when it is not its verb. */
export const expandLocalFiles = (line: string): string => expandReplace(expandImport(line))

/** Split a command line on TOP-LEVEL `;` — a copy of the editor Terminal's splitter
 *  (client/src/editor/commandChain.ts), kept in sync by hand: the CLI ships with no workspace deps.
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
 *  because the editor's CLI entry (runEditorCommandChain) takes a line starting with `import` verbatim —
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

const VERSION: string = (() => {
  try { return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0' } catch { return '0.0.0' }
})()
const USAGE = [
  `galatrix ${VERSION} — drive a running Galatrix editor`,
  '',
  '  galatrix pair <code> [--server <url>] ["command ; command"]   a prompt, or one-shot commands',
  '  galatrix mcp [code] [--server <url>]                          an MCP server for AI apps (stdin/stdout)',
  '  galatrix --version | --help',
  '',
  '  <code>: in the editor, Editor Settings → Expose to CLI → Start.',
  '  --server: the editor server; $GALATRIX_SERVER, else http://localhost:4005 (a local development server).',
  '            For the hosted editor: --server https://editor-api.galatrix.com',
].join('\n')

/** Exit once stdout has written everything: a pipe on some systems writes asynchronously, and exiting at once can
 *  cut the last reply (an MCP response, a REPL result) off half-way. */
const exitAfterOutput = (code: number) => { process.stdout.write('', () => process.exit(code)) }

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--version') || args[0] === '-v') { console.log(VERSION); return }
  if (args.includes('--help') || args[0] === '-h' || args[0] === 'help') { console.log(USAGE); return }
  // `--server <url>` may come anywhere; every other word is positional (the code, then a one-shot command).
  const si = args.indexOf('--server')
  const server = (si >= 0 && args[si + 1]) || process.env.GALATRIX_SERVER || 'http://localhost:4005'
  const positional = args.slice(1).filter((a, i, rest) => a !== '--server' && rest[i - 1] !== '--server')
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
    // A one-shot is a SCRIPTED call, so its exit status has to mean something: without this a failed command
    // still exited 0, silently continuing `galatrix pair … "…" && next-step` and passing CI steps that had
    // actually failed. Two failure shapes count: expandImport throwing here (unreadable path / unknown type /
    // over the size cap) and the editor answering with `err` lines (unknown command, bad args, and the
    // "connection lost before a result arrived" line the transport synthesises on a dropped socket).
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
  console.log(`${COLORS.ok}paired ✓${RESET}  — same commands as the editor Terminal ("help"). Ctrl-D to quit.`)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'galatrix> ' })
  rl.prompt()
  // Lines run one after another, in order, and stdin closing (the end of a piped script) waits for them: it used to
  // cut the output while the commands still ran, so a "retry" of what looked failed ran them twice.
  // (Prompting a closed readline throws, which is what used to end a piped run after its first answer.)
  let queue: Promise<void> = Promise.resolve()
  let inputDone = false
  rl.on('line', (line) => {
    queuedLines++
    queue = queue.then(async () => {
      const t = line.trim()
      if (t) { try { for (const msg of expandChain(t)) print(await sendLine(session, msg)) } catch (e) { console.error(e instanceof Error ? e.message : String(e)) } }
      if (!inputDone) rl.prompt()
    }).catch((e) => { console.error(e instanceof Error ? e.message : String(e)) }).finally(() => { queuedLines-- })
  })
  rl.on('close', () => { inputDone = true; void queue.then(() => { session.close(); exitAfterOutput(0) }) })
}

// Run only when executed as the CLI entry point (not when imported for testing).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
