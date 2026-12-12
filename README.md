# galatrix CLI

Drive a **running [Galatrix](https://play.galatrix.com) editor from your terminal** — the same commands as the
editor's built-in Terminal (`spawn`, `move`, `set`, `run <json>`, `scene`, …), typed at a prompt or scripted.

Useful for repeatable scene edits, batch spawning, importing assets straight off your disk, and building maps
from a script. Every command is deterministic (no AI), and scene edits are **undoable** in the editor.

```console
node dist/cli.js pair ABCDE-FGHIJ --server https://editor-api.galatrix.com
paired ✓  — same commands as the editor Terminal ("help"). Ctrl-D to quit.
galatrix> spawn box Wall 0 1 0
galatrix> tag Wall goal
galatrix> scene
```

## Install

Needs [Node.js](https://nodejs.org) 18 or newer. The package is not on the npm registry; build it from this repo:

```bash
git clone https://github.com/Galatrix-com/Galatrix-CLI
cd Galatrix-CLI
npm install
npm run build   # → dist/cli.js
npm link        # optional: a global `galatrix` command, from any folder
```

The only runtime dependency is `ws`. `galatrix --version` says which version you have; `galatrix --help` lists the
ways to run it.

**Point it at the editor once.** For the editor at [editor.galatrix.com](https://editor.galatrix.com), set
`GALATRIX_SERVER` (or pass `--server https://editor-api.galatrix.com` every time):

```bash
export GALATRIX_SERVER=https://editor-api.galatrix.com            # macOS / Linux
$env:GALATRIX_SERVER = "https://editor-api.galatrix.com"           # Windows PowerShell
```

Without it, the CLI looks for a local development server at `http://localhost:4005`.

## Pair

**1. Get a code.** In the editor at [editor.galatrix.com](https://editor.galatrix.com): **Editor Settings → Expose
to CLI → set the Window (minutes) → Start.** Copy the code (e.g. `ABCDE-FGHIJ`) and leave the editor tab open.

**2. Pair** — in a terminal on the **same machine** as the editor, from this folder:

```bash
node dist/cli.js pair ABCDE-FGHIJ
```

You land at a `galatrix>` prompt. `Ctrl-D` to quit.

**One-shot** — run a `;`-chain and exit instead of opening the prompt:

```bash
node dist/cli.js pair ABCDE-FGHIJ "spawn box Wall 0 1 0 ; tag Wall goal"
```

**Server** — `--server <url>` (or `--server=<url>`), else `GALATRIX_SERVER`, else `http://localhost:4005`.

With `npm link`, every example here works as `galatrix pair …` from any folder.

## Commands

Type `help` for the full list. The essentials:

- **Read** — `scene` · `ls [entities|assets|scripts]` · `find <query|#tag>` · `inspect <name>` ·
  `get <path>` · `console [errors|warn]` · `actions` (the full `run <json>` op catalog)
- **Play & view** — `select <name>|#tag|all` · `play` / `stop` · `pause` / `resume` / `step` · `playstate` ·
  `focus [name]` · `view top|front|iso` · `screenshot [game] [width] [file.png]` (saved to your disk)
- **Edit** — `spawn <kind> [name] [x y z]` · `move` / `rotate` / `scale` · `rename` · `tag` · `duplicate` ·
  `delete` · `attach <script> <name>` · `parent` / `unparent` · `bake` (NavMesh) · `snap` ·
  `set <path> = <value>`
- **Project** — `map [list|new|switch|…]` (sub-maps) · `kit [list|import|export]` · `save` · `load` (replaces the open map; not undoable) ·
  `import [<type>] <path> [name]` · `replace [<type>] <name> <path>` (an existing asset in place, a block
  grid's palette and settings included) · `run <json>` (any editor action, verbatim)

```bash
spawn box Wall 0 1 0             # create an entity
set gameSettings.gravity = -60   # tweak a setting
set Wall.color = "#ff0000"
import ./tree.glb                # pull a local asset in — type inferred from the extension
play                             # enter Play mode…
console errors                   # …then read runtime script errors
screenshot game shot.png         # a picture of the Game window, saved here as shot.png
```

`import` reads the file off **your** disk and sends the bytes (the browser editor can't read a path itself).
Models, textures, audio, fonts, scripts, data (`.json`) and shaders are recognised; keep files under ~2.9 MB
(the relay caps a message at 4 MB). Put a path with spaces in "quotes". A `.gltf` must carry its buffers and
textures inside it (embedded), or use a `.glb`: only the one file is sent.

## Exit status

A **one-shot** run reports success through its exit code, so it composes with `&&`, `set -e` and CI steps:

| Code | Meaning |
|---|---|
| `0` | the command ran and the editor reported no error |
| `1` | the command failed — the editor returned an error, the local file in an `import` couldn't be used, the pairing code was rejected, or the arguments were wrong |

```bash
galatrix pair ABCDE-FGHIJ "spawn box Wall 0 1 0" && echo "only runs if the spawn worked"
```

The interactive prompt exits `0` when you quit (Ctrl-D). With piped input (a script), it exits `1` if the session
ends while lines are still queued — those never ran.

## MCP server for AI apps

`galatrix mcp [code] [--server <url>]` serves the editor to an AI app that supports MCP servers, over
stdin/stdout. Add it to the app's MCP config:

```json
{ "mcpServers": { "galatrix": { "command": "galatrix", "args": ["mcp", "--server", "https://editor-api.galatrix.com"] } } }
```

The app asks the user for the code and calls the `pair` tool (or pass the code after `mcp`, or set
`GALATRIX_CODE`). Tools: `pair`, `help`, `scene`, `list`, `find`, `inspect`, `get`, `get_script`, `console`,
`camera`, `screenshot` (returns the picture), `run`, `set`, `replace_script`, `playtest`, `undo`, `command`.
Publishing is refused, and it reads no files (imports from disk go through `galatrix pair`). On Windows, run it as
`"command": "node", "args": ["C:/path/to/Galatrix-CLI/dist/cli.js", "mcp", …]` with the full path of this folder
(`cd` here and run `pwd` to see it). Needs 0.1.0 or newer (`galatrix --version`).
Setup, tools and troubleshooting: **https://play.galatrix.com/editor/docs/guide/ai-apps**. Source: `src/mcp.ts`.

## How it works & limits

Pairing redeems a **code** over a WebSocket relay. The code works for the whole Window you chose — it's
**reusable** within that window, not single-use. The CLI:

- must connect from the **same IP** as the editor browser tab (your own machine),
- holds **one** session at a time (a second CLI is refused with `already_paired` — disconnect the first),
- stays valid until the **Window** runs out or you press **Stop**; the editor tab reloading, being
  backgrounded, or briefly closing does **not** end it (a returning editor picks the session back up),
- **stores nothing** — the ephemeral code lives only for this process.

Everything the editor Terminal does works over the bridge — scene edits, reads, `save` (the local autosave) and
`publish` (submits for review) — **except `ai`**: the editor's AI Chat stays in the editor. (`galatrix mcp` also
refuses `publish`: publishing is the person's own step.)

## Docs

Full command reference: **https://play.galatrix.com/editor/docs/guide/cli**

## License

[Apache-2.0](LICENSE). See also [NOTICE](NOTICE).
