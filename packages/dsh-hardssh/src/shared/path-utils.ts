/**
 * Shared path utilities (host + browser; zero `node:*` imports).
 *
 * This is the single source of truth for local-path comparison, containment,
 * and anchor <-> remote-root translation across host seams and client UI.
 *
 * @module dsh-hardssh/shared/path-utils
 */

/** Normalize an anchor for comparison (Windows case-insensitive; POSIX not).
 *  Resolves `.` and `..` segments so traversal strings like `<anchor>/../x`
 *  never falsely match as descendants of `<anchor>`. */
export function normalizeAnchorPath(path: string): string {
  const windowsStyle = /^[a-zA-Z]:[\\/]/.test(path) || path.includes('\\')
  const canonical = normalizeComparisonPath(path)
  if (windowsStyle) {
    const normalized = canonical.replace(/\//g, '\\')
    const rootLength = /^[a-zA-Z]:\\/.test(normalized) ? 3 : 0
    return trimTrailing(normalized, rootLength).toLowerCase()
  }
  const rootLength = canonical.startsWith('/') ? 1 : 0
  return trimTrailing(canonical, rootLength)
}

/** Drop trailing separators (either spelling) without touching the rest. */
export function trimTrailingSeparators(path: string): string {
  return path.replace(/[\\/]+$/, '')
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
 * separators dropped, Windows drive letter lowercased.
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
 */
export function isPathUnder(root: string | undefined, path: string): boolean {
  if (root === undefined || root === '') return false
  const r = normalizeComparisonPath(root)
  const p = normalizeComparisonPath(path)
  const fold = /^[a-zA-Z]:/.test(r)
  const nr = fold ? r.toLowerCase() : r
  const np = fold ? p.toLowerCase() : p
  if (np === nr) return true
  const prefix = nr.endsWith('/') ? nr : `${nr}/`
  return np.startsWith(prefix)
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

/**
 * Rewrite `<anchor>/<rest>` to `<remoteRoot>/<rest>` when `path` is the anchor
 * or under it; otherwise return `path` unchanged.
 * Resolves `.` / `..` lexically first so `<anchor>/../other` never becomes
 * `<remoteRoot>/../other`.
 */
export function translateAnchorPath(anchor: string, remoteRoot: string, path: string): string {
  const isWin = anchor.includes('\\') || /^[a-zA-Z]:/.test(anchor)
  const normA = normalizeComparisonPath(anchor)
  const normP = normalizeComparisonPath(path)
  const aa = isWin ? normA.toLowerCase() : normA
  const pp = isWin ? normP.toLowerCase() : normP
  const aTrim = aa.length > 1 && aa.endsWith('/') && !/^[a-z]:\/$/.test(aa) ? aa.slice(0, -1) : aa
  const pTrim = pp.length > 1 && pp.endsWith('/') && !/^[a-z]:\/$/.test(pp) ? pp.slice(0, -1) : pp
  if (pTrim === aTrim) return remoteRoot
  const prefix = aTrim.endsWith('/') ? aTrim : `${aTrim}/`
  if (pTrim.startsWith(prefix)) {
    const tail = normP.slice(prefix.length).replace(/^\/+/, '')
    if (tail === '') return remoteRoot
    const base = remoteRoot === '/' ? '' : remoteRoot.replace(/\/+$/, '')
    return `${base}/${tail}`
  }
  return path
}

/** Reverse of translateAnchorPath: remote root -> local anchor (POSIX remote). */
export function reverseTranslateAnchorPath(anchorPath: string, remoteRoot: string, remotePath: string): string | undefined {
  const root = remoteRoot.length > 1 ? remoteRoot.replace(/\/+$/, '') : remoteRoot
  if (remotePath === root) return anchorPath
  const prefix = root === '/' ? '/' : `${root}/`
  if (!remotePath.startsWith(prefix)) return undefined
  const isWin = anchorPath.includes('\\') || /^[a-zA-Z]:/.test(anchorPath)
  const sep = isWin ? '\\' : '/'
  const tail = remotePath.slice(prefix.length).replace(/\//g, sep)
  return `${anchorPath.replace(/[\\/]+$/, '')}${sep}${tail}`
}
