# galatrix CLI

Drive a **running [Galatrix](https://play.galatrix.com) editor from your terminal** — the same commands as the
editor's built-in Terminal (`spawn`, `move`, `set`, `run <json>`, `scene`, …), typed at a prompt or scripted.

Useful for repeatable scene edits, batch spawning, importing assets straight off your disk, and building maps
from a script. Every command is deterministic (no AI), and scene edits are **undoable** in the editor.

```console
npx -y @galatrix/cli pair ABCDE-FGHIJ
paired ✓  — same commands as the editor Terminal ("help"). Ctrl-D to quit.
galatrix> spawn box Wall 0 1 0
galatrix> tag Wall goal
galatrix> scene
```

## Set it up from your AI agent

Let Claude Code, Codex, Cursor or another AI agent build in the editor with you. Pick your agent: it gets a
short setup prompt, checks for Node.js, asks you for a pairing code and starts building.

<!-- Cursor opens straight from here. The other apps open through galatrix.com/mcp/, because GitHub drops
     app links (claude://, codex://, vscode://). The prompt itself lives in src/data/agents.ts in the
     galatrix.com repo; this Cursor link carries a copy of it. -->
[![Claude Code](https://img.shields.io/badge/Set_up_in-Claude_Code-22d3ee?style=for-the-badge&labelColor=0b1220)](https://galatrix.com/mcp/#claude-code)
[![Codex](https://img.shields.io/badge/Set_up_in-Codex-22d3ee?style=for-the-badge&labelColor=0b1220)](https://galatrix.com/mcp/#codex)
[![Cursor](https://img.shields.io/badge/Set_up_in-Cursor-22d3ee?style=for-the-badge&labelColor=0b1220)](https://cursor.com/link/prompt?text=Set%20up%20the%20Galatrix%20CLI%20so%20you%20can%20build%20my%20game%20with%20me%20in%20the%20Galatrix%20editor.%0A1.%20Check%20that%20%60node%20--version%60%20prints%2018%20or%20newer.%20If%20Node%20is%20missing%2C%20ask%20me%20before%20you%20install%20it.%0A2.%20Ask%20me%20for%20a%20pairing%20code.%20I%20get%20one%20in%20the%20editor%20at%20https%3A%2F%2Feditor.galatrix.com%20under%20Editor%20Settings%20%3E%20Expose%20to%20CLI%20%3E%20Start%2C%20and%20I%20keep%20that%20tab%20open%20on%20this%20computer.%0A3.%20Test%20the%20link%3A%20%60npx%20-y%20%40galatrix%2Fcli%20pair%20%3CCODE%3E%20%22scene%22%60.%20In%20Windows%20PowerShell%2C%20type%20%60npx.cmd%60%20for%20%60npx%60.%0A4.%20Build%20with%20one-shot%20commands%20in%20that%20same%20form%2C%20chaining%20several%20with%20%22%20%3B%20%22.%20Run%20%60help%60%20once%20to%20learn%20them.%20To%20check%20your%20work%2C%20run%20%60screenshot%20shot.png%60%20and%20look%20at%20the%20picture.%0A5.%20Then%20offer%20to%20add%20the%20Galatrix%20MCP%20server%20to%20your%20settings%20for%20next%20time%3A%20command%20%60npx%60%2C%20args%20%60-y%20%40galatrix%2Fcli%20mcp%60.%0ALeave%20%60publish%60%20to%20me.%20Full%20guide%3A%20https%3A%2F%2Feditor.galatrix.com%2Feditor%2Fdocs%2Fguide%2Fai-apps)
[![VS Code](https://img.shields.io/badge/Set_up_in-VS_Code-22d3ee?style=for-the-badge&labelColor=0b1220)](https://galatrix.com/mcp/#vscode)
[![Antigravity](https://img.shields.io/badge/Set_up_in-Antigravity-22d3ee?style=for-the-badge&labelColor=0b1220)](https://galatrix.com/mcp/#antigravity)
[![Copy the prompt](https://img.shields.io/badge/Any_agent-Copy_the_prompt-4b8dff?style=for-the-badge&labelColor=0b1220)](https://galatrix.com/mcp/#top)

Or add the MCP server yourself, once (see [MCP server for AI apps](#mcp-server-for-ai-apps)):

```bash
claude mcp add --scope user galatrix -- npx -y @galatrix/cli mcp
codex mcp add galatrix -- npx -y @galatrix/cli mcp
```

## Install

Needs [Node.js](https://nodejs.org) 18 or newer. Run it with `npx`, nothing to install first:

```bash
npx -y @galatrix/cli --help
```

Or install the `galatrix` command once, for any folder:

```bash
npm install -g @galatrix/cli
galatrix --version
```

The only runtime dependency is `ws`. `galatrix --version` says which version you have; `galatrix --help` lists the
ways to run it.

**From source:**

```bash
git clone https://github.com/Galatrix-com/Galatrix-CLI
cd Galatrix-CLI
npm install
npm run build   # → dist/cli.js
npm link        # optional: a global `galatrix` command, from any folder
```

It talks to the editor at [editor.galatrix.com](https://editor.galatrix.com) out of the box. For a local development
server, set `GALATRIX_SERVER` once (or pass `--server` every time):

```bash
export GALATRIX_SERVER=http://localhost:4005            # macOS / Linux
$env:GALATRIX_SERVER = "http://localhost:4005"           # Windows PowerShell
```

## Pair

**1. Get a code.** In the editor at [editor.galatrix.com](https://editor.galatrix.com): **Editor Settings → Expose
to CLI → set the Window (minutes) → Start.** Copy the code (e.g. `ABCDE-FGHIJ`) and leave the editor tab open.

**2. Pair** — in a terminal on the **same machine** as the editor:

```bash
galatrix pair ABCDE-FGHIJ
```

You land at a `galatrix>` prompt. `Ctrl-D` to quit.

**One-shot** — run a `;`-chain and exit instead of opening the prompt:

```bash
galatrix pair ABCDE-FGHIJ "spawn box Wall 0 1 0 ; tag Wall goal"
```

**Server** — `--server <url>` (or `--server=<url>`), else `GALATRIX_SERVER`, else `https://editor-api.galatrix.com` (the editor at editor.galatrix.com).

Without a global install, every example here works as `npx -y @galatrix/cli pair …`; from a source checkout, as
`node dist/cli.js pair …`.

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
{ "mcpServers": { "galatrix": { "command": "npx", "args": ["-y", "@galatrix/cli", "mcp"] } } }
```

One-click and per-app setup (Claude Code, Codex, Cursor, Claude Desktop): **https://galatrix.com/mcp/**.
For Claude Desktop there is also a one-click extension, `galatrix.mcpb`, on that page: drag it into Claude Desktop and it
installs the server, Node.js included. `npm run mcpb` builds it from `mcpb/manifest.json`.

The app asks the user for the code and calls the `pair` tool (or pass the code after `mcp`, or set
`GALATRIX_CODE`). Tools: `pair`, `help`, `scene`, `list`, `find`, `inspect`, `get`, `get_script`, `console`,
`camera`, `screenshot` (returns the picture), `run`, `set`, `replace_script`, `playtest`, `undo`, `command`.
Publishing is refused, and it reads no files (imports from disk go through `galatrix pair`). On Windows, an app
that can't start `npx` directly runs it as `"command": "cmd", "args": ["/c", "npx", "-y", "@galatrix/cli", "mcp", …]`;
from a source checkout, as `"command": "node", "args": ["C:/path/to/Galatrix-CLI/dist/cli.js", "mcp", …]`.
`npx` runs a copy installed with `npm install -g` or `npm link` when there is one, whatever its version: keep it
current (`npm install -g @galatrix/cli@latest`), or remove it (`npm uninstall -g @galatrix/cli`).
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

## Network and data

The CLI and its MCP server talk to one place: the Galatrix editor server, `https://editor-api.galatrix.com`
by default (or the server you set with `--server` / `GALATRIX_SERVER`), over a WebSocket. It sends the pairing
code and the editor commands you or your AI app run, and receives their results, including screenshots of the
scene. Nothing else: no telemetry, no analytics, no other hosts. It stores nothing on disk between runs.
`galatrix mcp` reads no local files; `galatrix pair` reads a file only when you `import` it, and writes one only
when you `screenshot` to a file name.

As a Claude Code plugin (`.claude-plugin/`), it runs the same MCP server from npm, pinned in `.mcp.json`:
`/plugin marketplace add Galatrix-com/Galatrix-CLI`, then `/plugin install galatrix@galatrix`. When releasing,
bump the version in `package.json`, `server.json`, `.mcp.json` and `.claude-plugin/plugin.json` together.

## Docs

Full command reference: **https://play.galatrix.com/editor/docs/guide/cli**

## License

[Apache-2.0](LICENSE). See also [NOTICE](NOTICE).
