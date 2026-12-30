/**
 * Anchor-path normalization shared by the host half and the browser half.
 *
 * The node half persists workspaces and compares a session cwd against an
 * anchor path; the browser half resolves the same cwd → workspace mapping for
 * the connection gate and the panels. Both must agree on what "inside this
 * anchor" means (Windows anchors are case-insensitive, POSIX anchors are not),
 * so the rule lives here — one implementation, imported by both.
 *
 * No imports on purpose: `src/base/ledger.ts` pulls `node:fs` for its own
 * persistence and therefore cannot enter the browser bundle, while this module
 * can (it is listed in `tsconfig.client.json` beside `src/protocol.ts`).
 * @module dsh-hardssh/base/anchor-path
 */

/** Normalize an anchor for comparison (Windows case-insensitive; POSIX not). */
export function normalizeAnchorPath(path: string): string {
  const windowsStyle = /^[a-zA-Z]:[\\/]/.test(path) || path.includes('\\')
  if (windowsStyle) {
    const normalized = path.replace(/\//g, '\\')
    const rootLength = /^[a-zA-Z]:\\/.test(normalized) ? 3 : 0
    return trimTrailing(normalized, rootLength).toLowerCase()
  }
  const rootLength = path.startsWith('/') ? 1 : 0
  return trimTrailing(path, rootLength)
}

/** Drop trailing separators (either spelling) without touching the rest. */
export function trimTrailingSeparators(path: string): string {
  return path.replace(/[\\/]+$/, '')
}

/** True when `candidate` equals `anchor` or is one of its descendants (lexical). */
export function isPathUnderAnchor(anchor: string, candidate: string): boolean {
  const normAnchor = normalizeAnchorPath(anchor)
  const normCandidate = normalizeAnchorPath(candidate)
  if (normCandidate === normAnchor) return true
  const sep = normAnchor.includes('\\') ? '\\' : '/'
  const prefix = normAnchor.endsWith(sep) ? normAnchor : `${normAnchor}${sep}`
  return normCandidate.startsWith(prefix)
}

function trimTrailing(path: string, minimumLength: number): string {
  let end = path.length
  while (end > minimumLength && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1
  return path.slice(0, end)
}

function normalizeSegments(parts: readonly string[]): string[] {
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      // Absolute paths cannot climb above their root; a relative prefix is
      // dropped (lexical best effort — callers of containment checks pass
      // absolute roots/paths).
      if (out.length > 0) out.pop()
      continue
    }
    out.push(part)
  }
  return out
}

/**
 * Lexically normalized comparison form for a LOCAL path: separators unified to
 * `/`, `.`/`..` resolved against the path root (never above it), trailing
 * separators dropped, Windows drive letter lowercased. No `node:path` import —
 * this module also enters the browser bundle.
 *
 * Without the `..` resolution, a path such as `~/.dsh/../.ssh/id_rsa` matched
 * the `~/.dsh` local-root prefix and escaped into the local backend.
 * @param path - a local root or candidate path.
 * @returns the comparison form (drive root as `c:/`, POSIX root as `/`).
 */
export function normalizeComparisonPath(path: string): string {
  const unified = path.replace(/\\/g, '/')
  if (/^[a-zA-Z]:/.test(unified)) {
    const drive = unified.slice(0, 2).toLowerCase()
    const rest = normalizeSegments(unified.slice(2).split('/'))
    return rest.length === 0 ? `${drive}/` : `${drive}/${rest.join('/')}`
  }
  if (unified.startsWith('//')) {
    const rest = normalizeSegments(unified.slice(2).split('/'))
    return `//${rest.join('/')}`
  }
  if (unified.startsWith('/')) {
    const rest = normalizeSegments(unified.split('/'))
    return rest.length === 0 ? '/' : `/${rest.join('/')}`
  }
  return normalizeSegments(unified.split('/')).join('/')
}

/**
 * True when `path` equals `root` or is under it (drive-letter roots compare
 * case-insensitively; everything else is case-sensitive).
 * @param root - a local root path (undefined/empty = no match).
 * @param path - the candidate path.
 * @returns whether the candidate belongs to the root.
 */
export function isPathUnder(root: string | undefined, path: string): boolean {
  if (root === undefined || root === '') return false
  const r = normalizeComparisonPath(root)
  const p = normalizeComparisonPath(path)
  const fold = /^[a-zA-Z]:/.test(r)
  const nr = fold ? r.toLowerCase() : r
  const np = fold ? p.toLowerCase() : p
  if (np === nr) return true
  // A root resolves to `c:/` (drive root) or `/` (POSIX root) or `//server/share`;
  // a regular root gets a single trailing separator appended.
  const prefix = nr.endsWith('/') ? nr : `${nr}/`
  return np.startsWith(prefix)
}
