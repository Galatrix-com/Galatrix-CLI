# Pairing the `galatrix` CLI with your editor

Drive your running editor from a terminal. A pairing code, the same machine, a time-boxed window.

## 1. In the editor

**Editor Settings → Expose to CLI → set Window (minutes) → Start.** Copy the code (e.g. `ABCDE-FGHIJ`).
The window now stays open for the whole duration you picked — backgrounding the editor tab is fine
(commands need the editor reachable, so if a command says the editor is not connected, focus its tab).

## 2. In a terminal (same machine as the editor)

With Node.js 18 or newer, nothing to install first:

```
npx -y @galatrix/cli pair ABCDE-FGHIJ
```

That opens a REPL — type commands (`scene`, `spawn box Wall 0 1 0`, `select all`, `help`), `Ctrl-D` to quit.
One-shot (runs a `;`-chain and exits):

```
npx -y @galatrix/cli pair ABCDE-FGHIJ "spawn box Wall 0 1 0 ; tag Wall goal"
```

After `npm install -g @galatrix/cli` the same commands are `galatrix pair …`. In Windows PowerShell, type
`npx.cmd` (or `galatrix.cmd`). From a source checkout, build it and run `node dist/cli.js pair …` instead.

The CLI talks to the editor at editor.galatrix.com by default. For a local development server, pass
`--server http://localhost:4005` or set `GALATRIX_SERVER` to it.

An AI app that supports MCP servers can use the same window: `galatrix mcp [code]` (see the README).

## Good to know

- **The code lasts the whole window.** One CLI at a time may attach, but the same code re-pairs after a
  drop — close the REPL, come back later, `galatrix pair` again with the same code until the window ends.
- **The window ends only when its duration elapses or you click Stop** in the editor panel. Reloading or
  backgrounding the editor tab does not end it — a returning editor reattaches automatically.
- **Same machine only.** The CLI must run from the same IP as the editor (`localhost` ↔ `localhost`).
  `your IP does not match the editor` → run it on the same box.
- **No AI over the bridge** — scene edits + reads, `save` (the local autosave) and `publish` work;
  `ai` stays in the editor by design.
