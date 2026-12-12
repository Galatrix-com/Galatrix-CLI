/**
 * What a local file looks like on a command line, shared by `galatrix pair` (which reads the file and sends its bytes)
 * and `galatrix mcp` (which does not read files, and so refuses a line that names one).
 */
import { extname } from 'node:path'

// A data: URL needs the right MIME so the browser decodes it (image/audio/font). GLTFLoader sniffs models, so
// the model MIME is cosmetic. Unknown extension → octet-stream.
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
