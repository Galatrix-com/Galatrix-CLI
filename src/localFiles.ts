/**
 * What a local file looks like on a command line, shared by `galatrix pair` (which reads the file and sends its bytes)
 * and `galatrix mcp` (which does not read files, and so refuses a line that names one).
 */
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

// A data: URL needs the right MIME so the browser decodes it (image/audio/font). The editor recognises model bytes
// itself, so the model MIME is only a label. Unknown extension → octet-stream.
export const MIME: Record<string, string> = {
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
}

// Extension → asset type, for the generic `import <path>` form (type omitted). The one source of truth for
// auto-detection; .gltf → model (not data) even though it's JSON, so it's listed before the .json → data rule.
export const EXT_TYPE: Record<string, string> = {
  '.glb': 'model', '.gltf': 'model',
  '.png': 'texture', '.jpg': 'texture', '.jpeg': 'texture', '.webp': 'texture',
  '.mp3': 'audio', '.ogg': 'audio', '.wav': 'audio', '.m4a': 'audio',
  '.ttf': 'font', '.otf': 'font', '.woff': 'font', '.woff2': 'font',
  '.js': 'script', '.ts': 'script', '.mjs': 'script', '.cjs': 'script',
  '.json': 'data',
  '.frag': 'shader', '.fs': 'shader', '.glsl': 'shader', '.vert': 'shader', '.vs': 'shader', '.glslv': 'shader', '.shader': 'shader',
}

/** Shaped like the asset payload the editor form carries: a data: URL, or a run of base64. */
export const payloadLike = (t?: string): boolean => !!t && (t.startsWith('data:') || /^[A-Za-z0-9+/=]{40,}$/.test(t))

/** Unmistakably meant as a filesystem path: a drive letter, a ./ or ../ prefix, or a known asset extension.
 *  (A base64 payload can contain `/` but never a drive letter, a dot, or a leading `./` — see payloadLike.) */
export const looksLikePath = (t: string): boolean =>
  !t.startsWith('data:') && (/^[A-Za-z]:[\\/]/.test(t) || /^\.\.?[\\/]/.test(t) || extname(t).toLowerCase() in EXT_TYPE || extname(t).toLowerCase() in MIME)

/** Asset kinds whose data is binary: sent as a `data:<mime>;base64,…` URL. The rest are text, sent as raw base64. */
export const BINARY_TYPES = new Set(['model', 'texture', 'audio', 'font'])

/** The stage a shader file holds, by its extension: .vert/.vs/.glslv → vertex, else fragment. */
export const shaderStage = (path: string): 'vertex' | 'fragment' => {
  const ext = extname(path).toLowerCase()
  return ext === '.vert' || ext === '.vs' || ext === '.glslv' ? 'vertex' : 'fragment'
}

/** The relay caps a message at 4 MB, and base64 inflates ~1.37×, so a file sent in one message stays under this. */
export const MAX_IMPORT_BYTES = 2_900_000

/** A local file's bytes as base64, refused past MAX_IMPORT_BYTES (checked before reading). */
export function readAsset(path: string): string {
  const size = statSync(path).size
  if (size > MAX_IMPORT_BYTES) throw new Error(`"${path}" is ${(size / 1024).toFixed(0)} KB — over the ~${Math.floor(MAX_IMPORT_BYTES / 1024)} KB limit for one file (the relay caps a message at 4 MB)`)
  return readFileSync(path).toString('base64')
}

/** The words of a command line; a "double-quoted" word may hold spaces (`import "./my tree.glb"`). */
export function words(line: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] ?? m[2]!)
  return out
}

/** An import/replace that names a file on disk. Sent as is, the path would reach the editor as the
 *  asset's DATA (an empty texture, reported imported). Two signs, each about where the editor reads its data: a
 *  token that can only be a path (`./x`, `C:/x`, `art/x.png`), or a data position — the last word — holding a file
 *  name (`import texture Logo logo.png`). A JSON value (from the first `{` or `[`) is data, never checked. */
export function namesLocalFile(seg: string): boolean {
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

