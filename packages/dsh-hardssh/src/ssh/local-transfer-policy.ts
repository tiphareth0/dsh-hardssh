/**
 * Host-side path policy for ssh_upload / ssh_download.
 *
 * These tools bridge remote I/O to the DSH host, so accepting an arbitrary
 * absolute local path would bypass the normal FileSystem sandbox. The only
 * trusted per-call root available to a tool body is the validated absolute cwd
 * stored on the invoking Agent's immutable SessionHeader.
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

export type LocalTransferDirection = 'upload-source' | 'download-destination'

function outside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)
}

function fail(path: string, root: string): never {
  throw new Error(`local transfer path '${path}' is outside the invoking session workspace '${root}'`)
}

/**
 * Canonicalize a possibly-missing destination through its nearest existing
 * ancestor AND resolve dangling symlinks along the way.
 *
 * `existsSync` follows links via `stat`, so a dangling symlink returns false
 * and the old canonicalFuturePath only normalized the parent — a download then
 * wrote through the link outside the workspace. lstat/readlink catch it.
 * @param targetPath - absolute local path to canonicalize.
 * @param depth - symlink recursion depth (guards loops).
 * @returns the canonical absolute path.
 */
function canonicalizeLocalTarget(targetPath: string, depth = 0): string {
  if (depth > 40) {
    throw Object.assign(new Error(`too many levels of symbolic links resolving '${targetPath}'`), { code: 'ELOOP' })
  }
  let cursor = resolve(targetPath)
  const suffix: string[] = []
  for (;;) {
    try {
      return resolve(realpathSync.native(cursor), ...suffix)
    } catch {
      // ENOENT/ENOTDIR, or a dangling symlink: inspect the entry itself.
    }
    let linkTarget: string | undefined
    try {
      if (lstatSync(cursor).isSymbolicLink()) linkTarget = readlinkSync(cursor)
    } catch {
      // The entry is genuinely absent: keep walking up.
    }
    if (linkTarget !== undefined) {
      const resolvedTarget = resolve(dirname(cursor), linkTarget)
      const base = canonicalizeLocalTarget(resolvedTarget, depth + 1)
      return suffix.length === 0 ? base : resolve(base, ...suffix)
    }
    const parent = dirname(cursor)
    if (parent === cursor) return resolve(cursor, ...suffix)
    suffix.unshift(basename(cursor))
    cursor = parent
  }
}

/**
 * Validate and canonicalize one local transfer path.
 *
 * Uploads must name an existing regular file. Downloads may create the final
 * file and missing parent directories, but their nearest existing ancestor is
 * canonicalized so an in-workspace symlink/junction cannot redirect the write
 * outside the session root.
 */
export function secureLocalTransferPath(
  exec: ToolRunContext,
  localPath: string,
  direction: LocalTransferDirection,
): string {
  const cwd = exec.agent?.session.header.cwd
  if (cwd === undefined) {
    throw new Error('local transfer denied: the tool call has no invoking session workspace')
  }
  if (!isAbsolute(cwd)) throw new Error('local transfer denied: invoking session cwd is not absolute')
  if (!isAbsolute(localPath)) throw new Error('local transfer path must be absolute')

  let root: string
  try {
    root = realpathSync.native(cwd)
  } catch {
    throw new Error(`local transfer denied: invoking session workspace '${cwd}' is unavailable`)
  }

  const requested = resolve(localPath)
  let canonical: string
  if (direction === 'upload-source') {
    try {
      canonical = realpathSync.native(requested)
    } catch {
      throw new Error(`local upload source '${localPath}' does not exist`)
    }
    if (!statSync(canonical).isFile()) throw new Error(`local upload source '${localPath}' is not a regular file`)
  } else {
    canonical = canonicalizeLocalTarget(requested)
  }

  if (outside(root, canonical)) fail(localPath, root)
  return canonical
}
