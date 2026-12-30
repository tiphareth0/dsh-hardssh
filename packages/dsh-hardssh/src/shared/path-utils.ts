/**
 * Shared path utilities (host + browser; zero `node:*` imports).
 *
 * This is the single source of truth for local-path comparison, containment,
 * and anchor <-> remote-root translation. Legacy `base/anchor-path.ts` and
 * `switch/anchor-path.ts` re-export from here.
 *
 * @module dsh-hardssh/shared/path-utils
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
 */
export function translateAnchorPath(anchor: string, remoteRoot: string, path: string): string {
  const norm = trimTrailingSeparators
  const a = norm(anchor)
  const isWin = a.includes('\\') || /^[a-zA-Z]:/.test(a)
  const normPath = (value: string): string => {
    let out = norm(value)
    if (isWin) out = out.replace(/\//g, '\\')
    return out
  }
  const p = normPath(path)
  const aa = isWin ? a.toLowerCase() : a
  const pp = isWin ? p.toLowerCase() : p
  if (pp === aa) return remoteRoot
  if (pp.startsWith(`${aa}\\`) || pp.startsWith(`${aa}/`)) {
    const tail = p.slice(a.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
    return tail === '' ? remoteRoot : `${remoteRoot.replace(/\/+$/, '')}/${tail}`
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
