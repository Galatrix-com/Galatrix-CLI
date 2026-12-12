/**
 * `screenshot` on this side of the relay: the editor answers with a data: URL on the result line, and the
 * picture belongs on disk (the CLI) or in the agent's context (the MCP server), never printed as text.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import type { ResultLine } from './session.js'

export const IMAGE_EXT: Record<string, string> = { '.png': 'png', '.jpg': 'jpg', '.jpeg': 'jpg', '.webp': 'webp' }
const IMAGE_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp'])

/** `screenshot … <file>`: the file is this side's business. The editor gets the line without it (plus the format
 *  the extension implies, unless one was given) and `saveImages` writes the picture there. A path with spaces
 *  goes in "quotes". Any other line comes back as it was. */
export function takeScreenshotPath(line: string): { line: string; out?: string } {
  const m = /^\s*screenshot\b(.*)$/i.exec(line)
  if (!m) return { line }
  let rest = m[1]!
  let out: string | undefined
  const quoted = /"([^"]+)"/.exec(rest)
  if (quoted && extname(quoted[1]!).toLowerCase() in IMAGE_EXT) { out = quoted[1]; rest = rest.replace(quoted[0], ' ') }
  const tokens = rest.trim().split(/\s+/).filter(Boolean)
  if (!out) {
    const i = tokens.findIndex((t) => extname(t).toLowerCase() in IMAGE_EXT)
    if (i < 0) return { line }
    out = tokens.splice(i, 1)[0]
  }
  if (!tokens.some((t) => IMAGE_FORMATS.has(t.toLowerCase()))) tokens.push(IMAGE_EXT[extname(out!).toLowerCase()]!)
  return { line: ['screenshot', ...tokens].join(' '), out }
}

export const FORMAT_OF_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

/** A stamp for a file name in local time, as the user's clock reads: 20261211-142530. */
const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Write every picture a result carries to disk (to `out`, else galatrix-screenshot-<time>.<ext> in the current
 *  folder) and swap its data for where it went — a data: URL is no use printed in a terminal. When the editor
 *  had to send another format than `out` names (a PNG too big for one message comes as a JPEG), the extension
 *  follows the bytes and the line says so. */
export function saveImages(lines: ResultLine[], out?: string, now = new Date()): ResultLine[] {
  const shown: ResultLine[] = []
  let n = 0
  for (const l of lines) {
    if (!l.image) { shown.push(l); continue }
    shown.push({ kind: l.kind, text: l.text })
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(l.image)
    if (!m || !m[2]) { shown.push({ kind: 'err', text: 'the picture came in a form this CLI cannot read — update the CLI' }); continue }
    const ext = FORMAT_OF_MIME[m[1]!] ?? 'png'
    n++
    let file = out ? (n > 1 ? out.replace(/(\.[^.\\/]+)?$/, `-${n}$1`) : out) : `galatrix-screenshot-${stamp(now)}${n > 1 ? `-${n}` : ''}.${ext}`
    const asked = file
    if (IMAGE_EXT[extname(file).toLowerCase()] !== ext) file = file.slice(0, file.length - extname(file).length) + '.' + ext
    // Only the exact file the user named may be overwritten. A name made here (the default, a -2 for a second
    // picture, a swapped extension) takes the next free number rather than replace a file that is already there.
    if (file !== out) {
      const base = file.slice(0, file.length - extname(file).length)
      for (let k = 2; existsSync(file); k++) file = `${base}-${k}.${ext}`
    }
    if (out && file !== asked) {
      const why = IMAGE_EXT[extname(asked).toLowerCase()] !== ext ? `the editor sent a ${ext.toUpperCase()}` : `${basename(asked)} already exists`
      shown.push({ kind: 'info', text: `${why}, so it is saved as ${basename(file)}, not ${basename(asked)}` })
    }
    try {
      writeFileSync(file, Buffer.from(m[3]!, 'base64'))
      shown.push({ kind: 'ok', text: `saved → ${resolve(file)}` })
    } catch (e) {
      shown.push({ kind: 'err', text: `could not save ${file}: ${e instanceof Error ? e.message : String(e)}` })
    }
  }
  return shown
}
