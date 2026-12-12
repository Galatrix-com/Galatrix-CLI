/**
 * `galatrix mcp` — the editor as an MCP server, for AI apps that speak the Model Context Protocol. The app
 * starts this process and talks JSON-RPC 2.0 over stdin and
 * stdout, one message per line; each tool becomes a command line for the paired editor, over the same relay,
 * pairing code and window as `galatrix pair` (session.ts). The editor still runs everything.
 *
 * Written against the protocol directly rather than its SDK: the CLI has one dependency, and the part used
 * here (initialize, tools/list, tools/call, ping) is small and stable.
 *
 * stdout carries protocol messages only. Anything for a person goes to stderr.
 */
import * as readline from 'node:readline'
import { connect, type CliSession, type ResultLine } from './session.js'
import { BINARY_TYPES, looksLikePath, payloadLike } from './localFiles.js'
import { VERSION } from './version.js'

/** Newest first. An app asking for one of these gets it; any other request is answered with the first. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/** Tool text past this is cut, with a note. Apps cap one tool result (some at about 25K tokens), so stay well
 *  under: ~15K tokens. */
const MAX_TEXT_CHARS = 60_000
/** The largest picture passed on to the app, as base64 (one relay message holds 4 MB). */
const MAX_IMAGE_B64 = 4 << 20
/** One page of `help` (the action catalog is ~114K characters): ~10K tokens. */
const HELP_PAGE_CHARS = 40_000
/** Lines of context kept around each `help` search hit. */
const SEARCH_CONTEXT = 3
/** How long one tool call may wait for the editor. Builds and big imports take seconds; a reply that never comes
 *  (the editor's tab closed mid-command) must not hold the app forever. */
const TOOL_TIMEOUT_MS = 180_000


export const INSTRUCTIONS = [
  'Galatrix editor tools: these act on a Galatrix map open in the user\'s browser.',
  'Start with `pair`: the user gets a code in the editor (Editor Settings → Expose to CLI → Start) and gives it to you.',
  'Then read before you write: `scene`, `list`, `find` (`*` = everything), `inspect`. `help` with topic "actions" is the full op catalog `run` takes, in pages — or search it (search "createScript").',
  'Map edits can be undone (`undo`), but the editor has ONE history, shared with the user: undo only what you did. A few Terminal commands cannot be undone (`load` replaces the map, `save`/`export` write it out). Edits are refused during Play — `playtest` stop first.',
  'Look at your work with `screenshot`; frame it first with `camera` (a view, and an entity to focus on). Before a play-test, `command` "console clear" so `console` then shows only new messages; read runtime errors with `console` after `playtest` play.',
  'This server does not read files: an import from the user\'s disk is `galatrix pair <code> "import ./file"`, run by the user.',
  'If the editor tab is in the background, the browser pauses play-mode loops: the game stands still while commands keep answering.',
  'Publishing is not available here: it stays a step the user takes in the editor.',
].join('\n')

type Json = Record<string, unknown>
interface Tool {
  name: string
  title: string
  description: string
  inputSchema: Json
  annotations: Json
  /** The command line(s) to send for these arguments, or why the call is refused. (`pair` is handled apart.) */
  line: (a: Json) => string | { error: string }
}

const str = (description: string, extra: Json = {}) => ({ type: 'string', description, ...extra })
const num = (description: string, extra: Json = {}) => ({ type: 'number', description, ...extra })
const obj = (properties: Json, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
const READ = { readOnlyHint: true, openWorldHint: false }
/** Edits overwrite and delete as well as add, so they are not marked non-destructive. */
const EDIT = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }

/** One value of a command line (a name, a path, a query). A `;` would chain a second command after it — through a
 *  read-only tool, a write an app may run without asking — so it is refused rather than escaped. */
function plain(v: unknown, what: string): string | { error: string } {
  const s = String(v ?? '').trim()
  if (!s) return { error: `give the ${what}` }
  if (s.includes(';')) return { error: `the ${what} cannot contain ";"` }
  return s
}
/** One of `values`, checked here: an app may send anything, and the value goes into a command line. */
function oneOf(v: unknown, values: readonly string[], what: string, fallback?: string): string | { error: string } {
  if ((v === undefined || v === null) && fallback !== undefined) return fallback // some apps send null for "not given"
  return typeof v === 'string' && values.includes(v) ? v : { error: `${what} must be one of: ${values.join(', ')}` }
}
/** Build a line from parts, any of which may be a refusal. */
function lineOf(...parts: Array<string | { error: string }>): string | { error: string } {
  for (const p of parts) if (typeof p !== 'string') return p
  return (parts as string[]).filter(Boolean).join(' ')
}
const whole = (v: unknown) => (v === undefined || v === null || v === '' ? '' : String(Math.max(1, Math.floor(Number(v) || 1))))
/** A picture width: "full", or whole pixels 16–8192. Anything else is refused (a bad width used to become 1 → 16 px). */
function pixels(v: unknown): string | { error: string } {
  if (v === undefined || v === null || v === '') return ''
  if (v === 'full') return 'full'
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN
  return Number.isInteger(n) && n >= 16 && n <= 8192 ? String(n) : { error: 'width must be a number of pixels, 16–8192 (or set full: true for the view\'s own size)' }
}

/** Commands an agent may not send through this server. Publishing a map is the user's call, made in the editor. */
const REFUSED: Record<string, string> = {
  publish: 'publishing is not available to AI apps — the user publishes from the editor',
  ai: 'the editor\'s own AI is not available here',
}
/** The editor takes a line starting with one of these whole; nothing after it runs as a second command. */
const VERBATIM = new Set(['run', 'do', 'import', 'ai'])
const NO_FILES = 'this server does not read files: ask the user to run `galatrix pair <code> "import ./file"` (or "replace <name> ./file") in a terminal'
/** An import/replace that names a file on disk. This server sends no file, so the path would reach the editor as the
 *  asset's DATA (an empty texture, reported imported). Two signs, each about where the editor reads its data: a
 *  token that can only be a path (`./x`, `C:/x`, `art/x.png`), or a data position — the last word — holding a file
 *  name (`import texture Logo logo.png`). A JSON value (from the first `{` or `[`) is data, never checked. */
function namesLocalFile(seg: string): boolean {
  const words = seg.trim().split(/\s+/)
  const verb = words[0]?.toLowerCase()
  if (verb !== 'import' && verb !== 'replace') return false
  const json = words.findIndex((w) => /^[{[]/.test(w))
  const toks = (json >= 0 ? words.slice(1, json) : words.slice(1)).filter((t) => !payloadLike(t))
  if (!toks.length) return false
  // A binary asset's data is never short: `import texture logo.png Logo` (the CLI's path-then-name order) puts a file
  // name in the name slot and the name in the data slot. Text kinds keep short base64 (`import script Foo.js e30=`).
  if (verb === 'import' && BINARY_TYPES.has(words[1]?.toLowerCase() ?? '') && words.length >= 4 && !payloadLike(words[3])) return true
  const onlyPath = (t: string) => /^[A-Za-z]:[\\/]/.test(t) || /^\.\.?[\\/]/.test(t) || (/[\\/]/.test(t) && looksLikePath(t) && !t.startsWith('data:'))
  if (toks.some(onlyPath)) return true
  return json < 0 && looksLikePath(words[words.length - 1]!) && !payloadLike(words[words.length - 1])
}

/** Why the editor must not get this line, or null. The editor splits a chain only at a `;`, so the first word after
 *  EVERY `;` is checked, quoted or not: a copy of its quote rules could disagree with it (an escaped quote) and let
 *  a command through. The price is a rare false refusal, a `; publish` inside a quoted value. */
export function refusal(line: string): string | null {
  const first = line.trim().split(/[\s;]+/)[0]?.toLowerCase() ?? ''
  if (REFUSED[first]) return REFUSED[first]!
  // Whole or split is the editor's call, made on the first word up to whitespace: `run;publish X` is not a `run`
  // line to it — it splits it and runs publish.
  const verb0 = line.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  // An import/replace may come first or after any `;` (the editor takes a leading import whole; elsewhere it splits).
  // run/do lines are never split by the editor, so a `;` inside their JSON starts nothing.
  if (verb0 !== 'run' && verb0 !== 'do') for (const seg of verb0 === 'import' ? [line] : line.split(';')) if (namesLocalFile(seg)) return NO_FILES
  if (VERBATIM.has(verb0)) return null
  for (const part of line.split(';').slice(1)) {
    const verb = part.trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]+$/, '') ?? ''
    if (REFUSED[verb]) return `${REFUSED[verb]!} (a \`; ${verb}\` in the line counts, even inside quotes)`
  }
  return null
}

export const TOOLS: Tool[] = [
  {
    name: 'pair', title: 'Pair with the editor',
    description: 'Connect to the user\'s open Galatrix editor. The user gets the code in the editor: Editor Settings → Expose to CLI → Start. The code stays valid for the window the user chose, so pair again with the same code after a disconnect.',
    inputSchema: obj({ code: str('The pairing code, like ABCDE-FGHIJ') }, ['code']),
    annotations: { readOnlyHint: true, openWorldHint: true },
    line: () => '', // never sent: pairing is the server's own step (pairTool)
  },
  {
    name: 'help', title: 'Editor reference',
    description: 'Reference text from the editor. "actions" = how the editor works and the full op catalog `run` takes, with every field (long: it comes in pages, or pass `search` to get only the parts that mention a word, like "attachScript" or "onUpdate"). "commands" = every terminal command, for `command`.',
    inputSchema: obj({
      topic: str('Which reference', { enum: ['actions', 'commands'] }),
      search: str('Only the parts that mention this (any case)'),
      page: num('Which page, from 1 (default 1)'),
    }, ['topic']),
    annotations: READ,
    line: (a) => { const t = oneOf(a.topic, ['actions', 'commands'], 'topic'); return typeof t === 'string' ? (t === 'commands' ? 'help' : 'actions') : t },
  },
  {
    name: 'scene', title: 'Scene summary',
    description: 'A short summary of the open map: its name, which sub-map is open, how many entities and assets, and key settings. Call it first, and match it against what the user says is open before you edit. `list` names what is there.',
    inputSchema: obj({}), annotations: READ, line: () => 'scene',
  },
  {
    name: 'list', title: 'List what the map holds',
    description: 'Names: "entities" (with tag and components; the first 200), "assets" (every project asset by kind), "scripts", or "maps" (the sub-maps, the open one marked).',
    inputSchema: obj({ what: str('What to list (default entities)', { enum: ['entities', 'assets', 'scripts', 'maps'] }) }),
    annotations: READ,
    line: (a) => {
      const w = oneOf(a.what, ['entities', 'assets', 'scripts', 'maps'], 'what', 'entities')
      return typeof w !== 'string' ? w : w === 'assets' ? 'listassets' : w === 'maps' ? 'map list' : `ls ${w}`
    },
  },
  {
    name: 'camera', title: 'Move the editor camera',
    description: 'Frame the scene view before a `screenshot`: a standard view (top, front, iso, …) and/or an entity to focus on. Changes only the editor\'s camera, not the map.',
    inputSchema: obj({
      view: str('A standard view', { enum: ['top', 'bottom', 'front', 'back', 'left', 'right', 'iso'] }),
      focus: str('An entity to frame'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    line: (a) => {
      if ((a.view === undefined || a.view === null) && (a.focus === undefined || a.focus === null)) return { error: 'give a view, an entity to focus on, or both' }
      const v = a.view === undefined || a.view === null ? '' : oneOf(a.view, ['top', 'bottom', 'front', 'back', 'left', 'right', 'iso'], 'view')
      const f = a.focus === undefined || a.focus === null ? '' : plain(a.focus, 'focus')
      if (typeof v !== 'string') return v
      if (typeof f !== 'string') return f
      return [v && `view ${v}`, f && `focus ${f}`].filter(Boolean).join(' ; ')
    },
  },
  {
    name: 'find', title: 'Find entities',
    description: 'Entities whose name, tag or component matches. A substring, `#tag`, or `*` to anchor (Rifle*, *Spawn).',
    inputSchema: obj({ query: str('What to look for') }, ['query']), annotations: READ,
    line: (a) => lineOf('find', plain(a.query, 'query')),
  },
  {
    name: 'inspect', title: 'Inspect an entity or asset',
    description: 'Everything about one entity (transform, components) or one project asset (material, texture, model, prefab, script, …), by name or id.',
    inputSchema: obj({ name: str('Entity or asset name, or id') }, ['name']), annotations: READ,
    line: (a) => lineOf('inspect', plain(a.name, 'name')), // the editor reads the rest of the line: no quoting
  },
  {
    name: 'get', title: 'Read a value',
    description: 'Read a setting or an entity field by dot path: gameSettings.gravity, sceneSettings.fogColor, Wall.position, Wall.rigidBody.mass.',
    inputSchema: obj({ path: str('Dot path') }, ['path']), annotations: READ,
    line: (a) => lineOf('get', plain(a.path, 'path')),
  },
  {
    name: 'get_script', title: 'Read a script',
    description: 'A script asset\'s source. A long script can be read in parts with from_line and lines.',
    inputSchema: obj({ name: str('Script asset name'), from_line: num('First line, counted from 1'), lines: num('How many lines') }, ['name']),
    annotations: READ,
    line: (a) => lineOf('getscript', plain(a.name, 'name'), whole(a.from_line) && `fromLine:${whole(a.from_line)}`, whole(a.lines) && `lines:${whole(a.lines)}`),
  },
  {
    name: 'console', title: 'Read the editor console',
    description: 'Script and engine messages from the editor console, newest last. Read errors after `playtest` play, or after changing a script. To start clean before a play-test, `command` "console clear".',
    inputSchema: obj({ filter: str('Which messages', { enum: ['all', 'errors', 'warnings'] }), count: num('How many of the newest (default 30)') }),
    annotations: READ,
    line: (a) => {
      const f = oneOf(a.filter, ['all', 'errors', 'warnings'], 'filter', 'all')
      return lineOf('console', typeof f === 'string' ? (f === 'errors' ? 'errors' : f === 'warnings' ? 'warn' : '') : f, whole(a.count))
    },
  },
  {
    name: 'screenshot', title: 'Look at the editor',
    description: 'A picture of the scene view, or of the Game window while playing. It draws a fresh frame, so it works with the editor tab in the background. The 3D view only: the game HUD is not in it.',
    inputSchema: obj({
      view: str('scene (default) or game', { enum: ['scene', 'game'] }),
      width: num('Widest picture in pixels, 16–8192 (default 1280)'),
      full: { type: 'boolean', description: 'The view\'s own size, however wide (instead of width)' },
      format: str('jpg (default: light), png (exact pixels) or webp', { enum: ['jpg', 'png', 'webp'] }),
    }),
    annotations: READ,
    line: (a) => lineOf('screenshot', oneOf(a.view, ['scene', 'game'], 'view', 'scene'), a.full === true ? 'full' : pixels(a.width), oneOf(a.format, ['png', 'jpg', 'webp'], 'format', 'jpg')),
  },
  {
    name: 'run', title: 'Run editor actions',
    description: 'Change the map with ops from the action catalog (`help` topic "actions"): spawn, modify, delete, setComponent, createScript, attachScript, savePrefab, spawnPrefab, createMaterial, addMap, setSceneSettings, and more. One op or a list; a list is one undo step. Read ops (getScript, listAssets, inspectAsset, …) answer here too.',
    inputSchema: obj({ actions: { type: 'array', items: { type: 'object' }, description: 'A list of {"op": …} objects (one op = a list of one)' } }, ['actions']),
    annotations: EDIT,
    line: (a) => {
      const json = JSON.stringify(a.actions ?? null)
      if (!a.actions || typeof a.actions !== 'object') return { error: 'actions must be an {"op": …} object or a list of them' }
      return `run ${json}`
    },
  },
  {
    name: 'set', title: 'Write a value',
    description: 'Write a setting or an entity field by dot path (undoable): gameSettings.gravity = 60, Wall.color = "#ff0000".',
    inputSchema: obj({ path: str('Dot path'), value: str('The new value, as JSON: 60, true, "#ff0000", [0,1,0]. Text that is not JSON is taken as a string') }, ['path', 'value']),
    annotations: EDIT,
    line: (a) => {
      if (a.value === undefined) return { error: 'give a value' }
      // An app may send the value as JSON text (the schema) or as the value itself; either way the editor gets JSON.
      let json: string
      if (typeof a.value === 'string') { try { JSON.parse(a.value); json = a.value.trim() } catch { json = JSON.stringify(a.value) } } else json = JSON.stringify(a.value)
      return lineOf('set', plain(a.path, 'path'), '=', json)
    },
  },
  {
    name: 'replace_script', title: 'Replace a script\'s source',
    description: 'Put new source in an existing script asset, keeping its id, so every entity that uses it gets the change. Read it first with get_script. The editor refuses source that does not parse. To make a new script, use `run` with createScript.',
    inputSchema: obj({ name: str('Script asset name'), source: str('The whole new source') }, ['name', 'source']),
    annotations: EDIT,
    line: (a) => {
      const name = plain(a.name, 'script name')
      if (typeof name !== 'string') return name
      if (/\s/.test(name)) return { error: 'give the script\'s name, without spaces (rename it in the editor first if it has any)' }
      return `replace script ${name} ${Buffer.from(String(a.source ?? ''), 'utf8').toString('base64')}`
    },
  },
  {
    name: 'playtest', title: 'Play-test the map',
    description: 'Control Play mode: play, stop, pause, resume, step (one frame while paused), or state (the running game: player position, entities).',
    inputSchema: obj({ action: str('What to do', { enum: ['play', 'stop', 'pause', 'resume', 'step', 'state'] }) }, ['action']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    line: (a) => { const x = oneOf(a.action, ['play', 'stop', 'pause', 'resume', 'step', 'state'], 'action'); return x === 'state' ? 'playstate' : x },
  },
  {
    name: 'undo', title: 'Undo or redo',
    description: 'Undo the editor\'s last edits (a `run` list counts as one), or redo them. The editor has ONE history, shared with the user: undo only what you did. At most 50 steps a call.',
    inputSchema: obj({ steps: num('How many (default 1, at most 50)'), redo: { type: 'boolean', description: 'Redo instead of undo' } }),
    annotations: EDIT,
    line: (a) => Array(Math.min(50, Number(whole(a.steps) || 1))).fill(a.redo === true ? 'redo' : 'undo').join(' ; '),
  },
  {
    name: 'command', title: 'Run a terminal command',
    description: 'Any command of the editor Terminal (`help` topic "commands" lists them), for what the other tools do not cover: ls, select, focus, view, map, kit, bake, snap, duplicate, parent, prefab, save, export, build, … Chain with ;. Publishing is refused.',
    inputSchema: obj({ line: str('The command line') }, ['line']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    line: (a) => String(a.line ?? '').trim(),
  },
]

/** `help` text, cut to what was asked: the lines around each `search` hit, or one page. */
export function helpView(lines: ResultLine[], search?: string, page = 1): string {
  const all = lines.map((l) => l.text).join('\n').split('\n')
  if (search && search.trim()) {
    const q = search.trim().toLowerCase()
    const keep = new Set<number>()
    all.forEach((l, i) => { if (l.toLowerCase().includes(q)) for (let j = Math.max(0, i - SEARCH_CONTEXT); j <= Math.min(all.length - 1, i + SEARCH_CONTEXT); j++) keep.add(j) })
    if (!keep.size) return `nothing mentions "${search}" — try another word, or read it in pages`
    const out: string[] = []
    let prev = -2
    for (const i of [...keep].sort((x, y) => x - y)) { if (i !== prev + 1) out.push('…'); out.push(all[i]!); prev = i }
    const text = out.join('\n')
    return text.length > HELP_PAGE_CHARS ? text.slice(0, HELP_PAGE_CHARS) + `\n… more matches — search for something narrower than "${search}"` : text
  }
  const pages: string[] = []
  let cur = ''
  for (const l of all) {
    if (cur && cur.length + l.length + 1 > HELP_PAGE_CHARS) { pages.push(cur); cur = '' }
    cur += (cur ? '\n' : '') + l
  }
  if (cur || !pages.length) pages.push(cur)
  const n = Math.min(Math.max(1, Math.floor(page) || 1), pages.length)
  return pages.length === 1 ? pages[0]! : `${pages[n - 1]}\n\n— page ${n} of ${pages.length}${n < pages.length ? ` · next: page ${n + 1}` : ''}`
}

/** A command result as MCP content: text, plus each picture as image content. Nothing is written to disk: the
 *  app has the picture, and `screenshot` stays a read (an app may run reads without asking). */
export function toContent(lines: ResultLine[]): { content: Json[]; isError: boolean } {
  const content: Json[] = []
  for (const l of lines) {
    if (!l.image) continue
    // Only the picture types the editor makes, and no bigger than one relay message: anything else is not passed on.
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(l.image)
    if (m && m[2]!.length <= MAX_IMAGE_B64) content.push({ type: 'image', data: m[2], mimeType: m[1] })
  }
  // A console entry already says `[error]`; anything else the editor refused gets the word.
  let text = lines.map((l) => (l.kind === 'err' && !l.text.startsWith('[') ? `error: ${l.text}` : l.text)).join('\n')
  // A list of actions or a `;` chain can partly apply: the call fails, but the ✓ parts are in the map now.
  if (lines.some((l) => l.kind === 'err') && lines.some((l) => l.kind === 'ok' && l.text.startsWith('✓'))) {
    text += '\nThe ✓ parts above were applied — do not send them again; fix and resend only what failed.'
  }
  if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + `\n… cut at ${MAX_TEXT_CHARS} characters — ask for less (a narrower find, getScript with from_line/lines, dump page N)`
  content.unshift({ type: 'text', text: text || '(no output)' })
  return { content, isError: lines.some((l) => l.kind === 'err') }
}

/** Strip the `Script "X":` label getScript puts before a WHOLE source, so a read → edit → replace round trip is clean.
 *  A part (`Script "X", lines 1-40 of 200:`) keeps its label: it says where the part sits and that more follows. */
export function stripScriptLabel(lines: ResultLine[]): ResultLine[] {
  const [first, ...rest] = lines
  if (!first || first.kind === 'err') return lines
  // `Script "X":` or `Script "X" (runs on the client):` — the first line, ending in a colon.
  // Exactly the two whole-source forms: an Event Sheet's first line ends in a colon too, and its notice must stay.
  const label = /^Script "[^"\n]*"( \(runs on the client\))?:\r?\n/.exec(first.text)?.[0]
  if (!label) return lines
  return [{ ...first, text: first.text.slice(label.length) }, ...rest]
}

class UnknownTool extends Error { constructor(name: string) { super(`unknown tool: ${name}`) } }

export interface McpOptions {
  server: string
  code?: string
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  log?: (msg: string) => void
}

/** Serve MCP on stdin/stdout until stdin closes. */
export function runMcpServer(opts: McpOptions): Promise<void> {
  const out = opts.output ?? process.stdout
  const log = opts.log ?? ((m: string) => process.stderr.write(`[galatrix mcp] ${m}\n`))
  let code = opts.code
  let session: CliSession | null = null
  let connecting: Promise<CliSession> | null = null
  let lastClose = ''

  const write = (msg: Json) => out.write(JSON.stringify(msg) + '\n')
  /** tools/call requests still running, and those of them the app cancelled (notifications/cancelled). */
  const inFlight = new Set<string | number>()
  const cancelled = new Set<string | number>()

  /** A reply, or after TOOL_TIMEOUT_MS a line saying none came (a late reply is then dropped). */
  const withTimeout = (p: Promise<ResultLine[]>): Promise<ResultLine[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      p,
      new Promise<ResultLine[]>((res) => { timer = setTimeout(() => res([{ kind: 'err', text: `no answer from the editor in ${TOOL_TIMEOUT_MS / 1000} s — it may still be running there, and the editor runs one command at a time, so later calls wait behind it; check with \`scene\` in a moment before sending anything again` }]), TOOL_TIMEOUT_MS) }),
    ]).finally(() => clearTimeout(timer))
  }

  /** The live session, pairing (again) with the code we have when there is none. */
  const ensure = async (): Promise<CliSession> => {
    if (session) return session
    if (!code) throw new Error(lastClose
      ? `the last pairing ended (${lastClose}) — ask the user to check the code, or to Start a new window (Editor Settings → Expose to CLI), and call \`pair\` with it`
      : 'not paired yet — ask the user for the code (Editor Settings → Expose to CLI → Start) and call `pair`')
    if (!connecting) {
      const usedCode = code
      connecting = connect(opts.server, usedCode).then((s) => {
        session = s
        s.onClosed((reason, byRelay) => {
          if (session === s) session = null
          lastClose = reason
          // The relay ended the window (Stop, time up, editor gone): the code is spent, and pairing again with it
          // would only burn the relay's pairing budget. A dropped connection keeps the code.
          if (byRelay && code === usedCode) code = undefined
          log(`session ended: ${reason}`)
        })
        log(`paired with ${opts.server}`)
        return s
      }).catch((e: unknown) => {
        // A code the relay rejected stays rejected: forget it rather than spend the pairing budget on every call.
        const why = e instanceof Error ? e.message : String(e)
        if (/not recognized|window has ended|IP does not match/.test(why) && code === usedCode) { code = undefined; lastClose = why }
        throw e
      }).finally(() => { connecting = null })
    }
    return connecting
  }

  /** While a call waits on the editor, tell the app it is alive (when it asked, with a progress token): many apps
   *  give up on a silent call after about a minute, and a build or a big import takes longer. */
  const withProgress = async <T>(token: string | number | undefined, p: Promise<T>): Promise<T> => {
    if (token === undefined) return p
    let n = 0
    const tick = setInterval(() => { n++; write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message: `waiting for the editor (${n * 10} s)` } }) }, 10_000)
    try { return await p } finally { clearInterval(tick) }
  }

  const callTool = async (name: string, args: Json, progressToken?: string | number): Promise<Json> => {
    if (name === 'pair') return withProgress(progressToken, pairTool(args))
    return toolCall(name, args, progressToken)
  }
  const pairTool = async (args: Json): Promise<Json> => {
    const next = String(args.code ?? '').trim()
    if (!next) return { content: [{ type: 'text', text: 'give the code from the editor' }], isError: true }
    if (connecting) await connecting.catch(() => null) // let a pairing already under way finish before replacing it
    if (session && next === code) return { content: [{ type: 'text', text: 'already paired' }] }
    if (session) { const s = session; session = null; s.close() }
    code = next
    lastClose = ""
    try {
      const s = await ensure() // this pairing's own session: a second `pair` at once may replace `session`
      const scene = await withTimeout(s.send('scene'))
      const failed = scene.find((l) => l.kind === 'err')
      if (failed) return { content: [{ type: 'text', text: `paired, but the editor did not answer: ${failed.text}` }], isError: true }
      return { content: [{ type: 'text', text: `paired ✓ — the editor has open:\n${scene.map((l) => l.text).join('\n')}` }] }
    } catch (e) {
      return { content: [{ type: 'text', text: `pairing failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true }
    }
  }
  const toolCall = async (name: string, args: Json, progressToken?: string | number): Promise<Json> => {
    const tool = TOOLS.find((t) => t.name === name)
    if (!tool) throw new UnknownTool(name)
    const line = tool.line(args)
    if (typeof line !== 'string') return { content: [{ type: 'text', text: line.error }], isError: true }
    if (!line) return { content: [{ type: 'text', text: 'nothing to run' }], isError: true }
    const refused = refusal(line)
    if (refused) return { content: [{ type: 'text', text: refused }], isError: true }
    let s: CliSession
    try { s = await ensure() } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      return { content: [{ type: 'text', text: why }], isError: true }
    }
    // The whole line in one message: the editor splits a chain itself, with its own rules (no copy to drift).
    let lines = await withProgress(progressToken, withTimeout(s.send(line)))
    if (name === 'get_script') lines = stripScriptLabel(lines)
    if (name === 'help' && !lines.some((l) => l.kind === 'err')) {
      return { content: [{ type: 'text', text: helpView(lines, typeof args.search === 'string' ? args.search : undefined, Number(args.page) || 1) }] }
    }
    const result = toContent(lines)
    // The console's error ENTRIES (`[error] …`) are what was asked for, not a failed call; a transport error still is.
    if (name === 'console') result.isError = lines.some((l) => l.kind === 'err' && !l.text.startsWith('['))
    return result
  }

  /** One request → its response, or null for a notification (no id), which gets no answer. */
  const handle = async (raw: unknown): Promise<Json | null> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }
    const msg = raw as Json
    const id = msg.id as string | number | null | undefined
    const method = String(msg.method ?? '')
    const params = (msg.params ?? {}) as Json
    const reply = (result: Json): Json | null => (id === undefined ? null : { jsonrpc: '2.0', id, result })
    const fail = (codeNo: number, message: string): Json | null => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code: codeNo, message } })
    switch (method) {
      case 'initialize': {
        const asked = String(params.protocolVersion ?? '')
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'galatrix', title: 'Galatrix editor', version: VERSION },
          instructions: INSTRUCTIONS,
        })
      }
      case 'ping': return reply({})
      case 'tools/list':
        return reply({ tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) })
      case 'tools/call': {
        const token = ((params._meta ?? {}) as Json).progressToken as string | number | undefined
        if (id !== undefined && id !== null) inFlight.add(id)
        try {
          const result = await callTool(String(params.name ?? ''), (params.arguments ?? {}) as Json, token)
          // The app cancelled this call: it wants no answer (the command may still have run in the editor).
          if (id !== undefined && id !== null && cancelled.has(id)) return null
          return reply(result)
        } catch (e) {
          if (e instanceof UnknownTool) return fail(-32602, e.message)
          return reply({ content: [{ type: 'text', text: `failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true })
        } finally {
          if (id !== undefined && id !== null) { inFlight.delete(id); cancelled.delete(id) }
        }
      }
      case 'notifications/cancelled': {
        // Only a call still running can be cancelled; a late or unknown id is ignored (and kept nowhere).
        const target = params.requestId as string | number | undefined
        if (target !== undefined && inFlight.has(target)) cancelled.add(target)
        return null
      }
      default:
        // Notifications (no id) such as notifications/initialized need no answer.
        return fail(-32601, `method not found: ${method}`)
    }
  }

  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: opts.input ?? process.stdin })
    const pending = new Set<Promise<void>>()
    rl.on('line', (raw) => {
      if (!raw.trim()) return
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return }
      const safe = (m: unknown) => handle(m).catch((e) => { log(`handler failed: ${e instanceof Error ? e.message : String(e)}`); return null })
      // A batch (an array, from older protocol versions) is answered with one array of its responses.
      const p: Promise<void> = Array.isArray(parsed)
        ? (parsed.length ? Promise.all(parsed.map(safe)).then((rs) => { const out = rs.filter((r): r is Json => !!r); if (out.length) write(out as unknown as Json) })
          : Promise.resolve(void write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: empty batch' } })))
        : safe(parsed).then((r) => { if (r) write(r) })
      pending.add(p); void p.finally(() => pending.delete(p))
    })
    rl.on('close', () => { void Promise.all(pending).then(() => { session?.close(); resolve() }) })
    log(`ready (server ${opts.server}${code ? ', code given' : ', waiting for `pair`'})`)
  })
}
