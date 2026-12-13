/**
 * The pairing + command transport for the galatrix CLI. Pure/testable: connects to the Galatrix editor
 * server's relay, redeems the pairing code, then sends command lines and awaits their results. Stores
 * nothing — the ephemeral code is the only secret, and it lives only for this process.
 */
import { WebSocket } from 'ws'

/** The editor server behind editor.galatrix.com: the default unless `--server` or $GALATRIX_SERVER says otherwise
 *  (a local development server is `GALATRIX_SERVER=http://localhost:4005`). */
export const DEFAULT_SERVER = 'https://editor-api.galatrix.com'

/** The relay's cap on one message (4 MB), in bytes, less room for the frame. */
export const RELAY_MAX_BYTES = (4 << 20) - 4096
/** How long pairing may take before it is given up. */
const CONNECT_TIMEOUT_MS = 20_000

/** `image` = a data: URL the line carries (a `screenshot`); cli.ts writes it to a file. */
export interface ResultLine { kind: 'cmd' | 'out' | 'err' | 'ok' | 'info'; text: string; image?: string }

export interface CliSession {
  /** Send a command line to the editor; resolves with its output lines. */
  send(line: string): Promise<ResultLine[]>
  close(): void
  /** Fires when the session ends. `byRelay` = the relay ended the window (expiry, Stop, editor gone), so the code is
   *  spent; false = the connection dropped and the same code can pair again. */
  onClosed(cb: (reason: string, byRelay: boolean) => void): void
}

/** Pair with a running editor via the relay. Rejects on a bad/expired code, IP mismatch, etc. */
/** A server-sent text with control characters removed, before it can be printed (an error, a close reason). */
const clean = (s: unknown) => String(s ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

const KINDS = new Set<ResultLine['kind']>(['cmd', 'out', 'err', 'ok', 'info'])
/** A reply's lines, kept only in the shape this client expects (a server's reply is not trusted as is). */
function replyLines(raw: unknown): ResultLine[] {
  if (!Array.isArray(raw)) return [{ kind: 'err', text: 'the editor sent a reply this CLI cannot read' }]
  const out: ResultLine[] = []
  for (const l of raw) {
    if (!l || typeof l !== 'object' || typeof (l as ResultLine).text !== 'string') continue
    const { kind, text, image } = l as ResultLine
    out.push({ kind: KINDS.has(kind) ? kind : 'out', text, ...(typeof image === 'string' && image.startsWith('data:image/') ? { image } : {}) })
  }
  return out
}

export function connect(serverUrl: string, code: string): Promise<CliSession> {
  // A bare host means https, as in a browser (`editor-api.galatrix.com`) — but a local server speaks plain http.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(serverUrl)) {
    serverUrl = (/^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(serverUrl) ? 'http://' : 'https://') + serverUrl
  }
  const wsUrl = serverUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + '/cli-relay'
  return new Promise((resolve, reject) => {
    let ws: WebSocket
    // 8 MB: twice the real relay's own cap, so a misbehaving server cannot make this client take in more.
    try { ws = new WebSocket(wsUrl, { maxPayload: 8 << 20 }) } catch (e) { reject(e); return }
    const giveUp = setTimeout(() => { if (!paired) { reject(new Error(`no answer from ${serverUrl} in ${CONNECT_TIMEOUT_MS / 1000} s`)); ws.terminate() } }, CONNECT_TIMEOUT_MS)
    let paired = false
    let closedReason = '' // a relay 'closed' message's reason, kept for the error if it comes before pairing
    let ended = false // a relay 'closed' (with its reason) beats the raw socket close that follows it
    // Ids start somewhere random: a reply the editor sends late (after this connection replaced an earlier one) must not
    // match a request of ours by chance, as id 3 of every connection would.
    let nextId = 1 + Math.floor(Math.random() * 1_000_000_000)
    const pending = new Map<number, (lines: ResultLine[]) => void>()
    const closedCbs: Array<(reason: string, byRelay: boolean) => void> = []
    // Keepalive: a little traffic keeps NATs/proxies from idling the socket out, and a send failure
    // surfaces a dead connection promptly instead of on the user's next command.
    const hb = setInterval(() => { if (ws.readyState === ws.OPEN) { try { ws.send(JSON.stringify({ type: 'ping' })) } catch { /* close handler reports */ } } }, 25_000)
    const end = (reason: string, byRelay = false) => {
      if (ended) return
      ended = true
      clearInterval(hb)
      // Flush in-flight sends so an awaited command never hangs on a dead socket.
      for (const [, res] of pending) res([{ kind: 'err', text: `connection lost before a result arrived (${reason})` }])
      pending.clear()
      for (const cb of closedCbs) cb(reason, byRelay)
    }

    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello-cli', code })))
    ws.on('message', (raw) => {
      let m: Record<string, unknown>
      try { m = JSON.parse(String(raw)) as Record<string, unknown> } catch { return }
      switch (m.type) {
        case 'paired':
          paired = true
          clearTimeout(giveUp)
          resolve({
            send: (line) => new Promise((res) => {
              // Answered here, never left waiting: a dead socket does not call back, and the relay drops a socket
              // that sends a message over its cap (the window survives; the line would just never be answered).
              if (ended || ws.readyState !== ws.OPEN) { res([{ kind: 'err', text: 'the session has ended — pair again' }]); return }
              const id = nextId++
              const msg = JSON.stringify({ type: 'cmd', id, line })
              const bytes = Buffer.byteLength(msg)
              if (bytes > RELAY_MAX_BYTES) { res([{ kind: 'err', text: `that line is ${(bytes / 1048576).toFixed(1)} MB — over the relay's 4 MB message cap; split it up` }]); return }
              pending.set(id, res)
              ws.send(msg, (err) => { if (err && pending.delete(id)) res([{ kind: 'err', text: `could not send: ${err.message}` }]) })
            }),
            close: () => {
              ended = true
              clearInterval(hb)
              // Whatever is still waiting gets an answer, so no caller hangs on a session closed under it.
              for (const [, res] of pending) res([{ kind: 'err', text: 'the session was closed before a result arrived' }])
              pending.clear()
              ws.close()
            },
            onClosed: (cb) => closedCbs.push(cb),
          })
          break
        case 'result': {
          const cb = pending.get(m.id as number)
          if (cb) { pending.delete(m.id as number); cb(replyLines(m.lines)) }
          break
        }
        case 'closed':
          closedReason = clean(m.reason ?? 'closed')
          end(closedReason, true)
          ws.close()
          break
        case 'error':
          if (!paired) reject(new Error(explain(clean(m.error ?? 'error'))))
          break
      }
    })
    ws.on('error', (e) => { if (!paired) { clearTimeout(giveUp); reject(new Error(connectError(serverUrl, e))) } })
    ws.on('close', (closeCode) => {
      clearInterval(hb)
      clearTimeout(giveUp)
      if (!paired) { reject(new Error(closedReason ? `the relay closed the connection (${closedReason})` : 'connection closed before pairing')); return }
      // 1009 = the relay refused a line over its 4 MB message cap and dropped the socket. Name it, or the
      // generic "connection lost" below sends the user re-pairing and re-sending the same line.
      if (closeCode === 1009) { end('the last message was over the 4 MB cap and was refused — split it up; the code stays valid, so pair again with it'); return }
      // A raw drop (relay restart, network) — the WINDOW usually survives it, so say how to get back in.
      end('connection lost — the code stays valid for the window, so pair again with it')
    })
  })
}

/** Why a connection could not be made, said so the reader knows what to change (usually `--server`). */
export function connectError(serverUrl: string, e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const code = (e as { code?: string } | null)?.code ?? ''
  const status = raw.replace(/^.*response: /, 'HTTP ')
  // The hosted editor itself failing: the address is right, so say what else to check.
  if (serverUrl.replace(/\/+$/, '') === DEFAULT_SERVER) {
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|EAI_AGAIN/.test(raw)) return `can't reach ${serverUrl} — check your internet connection`
    if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(raw) || /Unexpected server response/.test(raw)) return `the editor server at ${serverUrl} is not answering${/Unexpected server response/.test(raw) ? ` (${status})` : ''} — try again in a minute`
    return raw
  }
  const hosted = `for the hosted editor, use --server ${DEFAULT_SERVER} (the default when GALATRIX_SERVER is not set)`
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(raw)) return `nothing is answering at ${serverUrl} — start that server, or ${hosted}`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|EAI_AGAIN/.test(raw)) return `can't find the server ${serverUrl} — check the address; ${hosted}`
  if (/Unexpected server response/.test(raw)) return `${serverUrl} answered, but it is not a Galatrix editor server (${status}) — ${hosted}`
  return raw
}

function explain(code: string): string {
  switch (code) {
    case 'bad_code': return 'the code was not recognized (window closed, or wrong code)'
    case 'session_expired': return 'the window has ended — Start a new one in the editor (Editor Settings → Expose to CLI)'
    case 'already_paired': return 'another CLI is already attached to this window — close it first (one at a time)'
    case 'ip_mismatch': return 'your IP does not match the editor — run the CLI on the same machine/network'
    case 'rate_limited': return 'too many attempts — wait a minute and try again'
    case 'cli_must_not_be_browser': return 'this endpoint refused a browser-style connection'
    default: return code
  }
}
