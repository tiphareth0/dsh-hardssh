/**
 * A small `node:fs/promises`-shaped adapter over a dsh `FileSystem`.
 *
 * C-class plugins that import `node:fs/promises` directly can switch to
 * `target.fsPromises()` with almost no code changes. Every operation goes
 * through the active workspace's `FileSystem`; nothing here touches the local
 * host filesystem.
 *
 * `dsh-fs` does not expose mkdir/rmdir primitives, so directory creation and
 * recursive removal need a little care (see `mkdir` / `rm` below). Backends
 * that do have native directory primitives can supply them through `hooks`.
 *
 * @module dsh-hardssh/sdk/fs-promises-adapter
 */
import { randomUUID } from 'node:crypto'
import { constants as osConstants } from 'node:os'
import { posix, win32 } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsDirEntry, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { FsPromisesAdapter } from '../runtime/types.ts'

/** Upper bound for a whole-file `readBytes` / binary `rename` fallback. */
const MAX_READ_BYTES = 512 * 1024 * 1024

const FS_ERRNO_MAP: Readonly<Record<string, string>> = {
  FS_NOT_FOUND: 'ENOENT',
  FS_PERMISSION_DENIED: 'EACCES',
  FS_SANDBOX_DENIED: 'EACCES',
  FS_NOT_DIRECTORY: 'ENOTDIR',
  FS_NOT_REGULAR_FILE: 'EISDIR',
  FS_ALREADY_EXISTS: 'EEXIST',
}

function errnoNumber(code: string): number | undefined {
  const table = (osConstants as unknown as { errno?: Record<string, number> }).errno
  return table?.[code]
}

function nodeError(code: string, message: string, cause?: unknown): NodeJS.ErrnoException {
  const error = new Error(message, cause === undefined ? undefined : { cause }) as NodeJS.ErrnoException
  error.code = code
  const errno = errnoNumber(code)
  if (errno !== undefined) error.errno = errno
  return error
}

/**
 * Translate a `dsh-fs` `FsError` code into the Node errno code callers expect
 * (`ENOENT`, `EACCES`, `ENOTDIR`, `EISDIR`, `EEXIST`). Errors without a mapped
 * code are returned unchanged, so non-fs failures keep their identity.
 */
export function fsErrorToNodeErrno(error: unknown): NodeJS.ErrnoException {
  const code = error !== null && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined
  const mapped = typeof code === 'string' ? FS_ERRNO_MAP[code] : undefined
  if (mapped === undefined) {
    return error instanceof Error ? error as NodeJS.ErrnoException : new Error(String(error)) as NodeJS.ErrnoException
  }
  const converted = new Error(error instanceof Error ? error.message : String(error), { cause: error }) as NodeJS.ErrnoException
  converted.code = mapped
  const errno = errnoNumber(mapped)
  if (errno !== undefined) converted.errno = errno
  return converted
}

function typeMode(type: 'file' | 'directory' | 'symlink' | 'other'): number {
  switch (type) {
    case 'directory': return 0o040755
    case 'symlink': return 0o120777
    case 'file':
    case 'other':
    default: return 0o100644
  }
}

function makeStats(type: 'file' | 'directory' | 'symlink' | 'other', size: number) {
  const isFile = type === 'file'
  const isDirectory = type === 'directory'
  const isSymbolicLink = type === 'symlink'
  const epoch = new Date(0)
  return {
    isFile: () => isFile,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => isSymbolicLink,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    size,
    mode: typeMode(type),
    mtimeMs: 0,
    mtime: epoch,
    atimeMs: 0,
    atime: epoch,
    ctimeMs: 0,
    ctime: epoch,
    birthtimeMs: 0,
    birthtime: epoch,
    dev: 0,
    ino: 0,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    blocks: 0,
  }
}

function makeDirent(entry: FsDirEntry, parentPath: string) {
  const type = entry.type
  return {
    name: entry.name,
    parentPath,
    path: parentPath,
    isFile: () => type === 'file',
    isDirectory: () => type === 'directory',
    isSymbolicLink: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  }
}

function isUtf8(encoding: string | null | undefined): boolean {
  if (typeof encoding !== 'string') return false
  const normalized = encoding.toLowerCase()
  return normalized === 'utf8' || normalized === 'utf-8'
}

interface ReadOptions {
  encoding: string | null | undefined
  signal: AbortSignal | undefined
}

function normalizeReadOptions(options?: { encoding?: string | null; signal?: AbortSignal } | string | null): ReadOptions {
  if (typeof options === 'string') return { encoding: options, signal: undefined }
  if (options === null || options === undefined) return { encoding: undefined, signal: undefined }
  return { encoding: options.encoding, signal: options.signal }
}

/** Optional native directory primitives for backends that have them. */
export interface FsPromisesAdapterHooks {
  mkdir?(canonicalPath: string, options: { recursive: boolean; signal?: AbortSignal }): Promise<void>
  rmdir?(canonicalPath: string, options: { recursive: boolean; signal?: AbortSignal }): Promise<void>
}

export interface FsPromisesAdapterOptions {
  /** Base directory for relative paths (usually `target.root`). */
  cwd?: string
  /** Host/target path flavour used to split parent directories. */
  platform?: 'posix' | 'win32'
  hooks?: FsPromisesAdapterHooks
}

function isNotFoundFsError(error: unknown): boolean {
  return error instanceof FsError && error.code === 'FS_NOT_FOUND'
    || (error as { code?: unknown } | null)?.code === 'FS_NOT_FOUND'
}

function isNotRegularFileFsError(error: unknown): boolean {
  return error instanceof FsError && error.code === 'FS_NOT_REGULAR_FILE'
    || (error as { code?: unknown } | null)?.code === 'FS_NOT_REGULAR_FILE'
}

/**
 * Create the `fs/promises`-compatible surface for one workspace filesystem.
 * All operations are scoped by the backend's own root confinement because they
 * are expressed as `FileSystem.resolve` + target operations.
 */
export function createFsPromisesAdapter(fs: FileSystem, options: FsPromisesAdapterOptions = {}): FsPromisesAdapter {
  const cwd = options.cwd
  const platform = options.platform ?? 'posix'
  const pathApi = platform === 'win32' ? win32 : posix
  const hooks = options.hooks

  async function resolveTarget(path: string, signal?: AbortSignal): Promise<FsTarget> {
    try {
      return await fs.resolve(path, { cwd, signal })
    } catch (error: unknown) {
      throw fsErrorToNodeErrno(error)
    }
  }

  async function statOf(path: string, signal?: AbortSignal) {
    try {
      const target = await fs.resolve(path, { cwd, signal })
      const info: FsInfo | undefined = await fs.stat(target, signal)
      if (info === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, stat '${path}'`)
      return { target, info }
    } catch (error: unknown) {
      throw fsErrorToNodeErrno(error)
    }
  }

  /**
   * Recursively delete contained files. `FileSystem.deleteFile` only removes
   * regular files, so empty directories can remain unless the backend supplied
   * an `rmdir` hook; recursive deletion still removes every file it can reach.
   * `listDir` reports symlinks that point at files/directories as their target
   * type, while `deleteFile` resolves through a symlink before unlinking. To
   * avoid deleting a link's target, entries that `lstat` identifies as links
   * are skipped: the adapter cannot unlink a link itself with dsh-fs primitives.
   */
  async function removeTree(directory: FsTarget, signal?: AbortSignal): Promise<void> {
    const entries = await fs.listDir(directory, signal)
    for (const entry of entries) {
      let isSymlink = false
      try {
        const linkInfo = await fs.lstat(entry.target.displayPath, { cwd }, signal)
        isSymlink = linkInfo?.type === 'symlink'
      } catch (error: unknown) {
        // Tolerate minimal FileSystem test doubles that omit lstat; real
        // backend failures (abort, permission) still propagate.
        if (!(error instanceof TypeError)) throw error
      }
      if (isSymlink) continue
      if (entry.type === 'directory') {
        await removeTree(entry.target, signal)
        try {
          await fs.deleteFile(entry.target, undefined, signal)
        } catch (error: unknown) {
          if (!isNotRegularFileFsError(error) && !isNotFoundFsError(error)) throw error
        }
      } else {
        try {
          await fs.deleteFile(entry.target, undefined, signal)
        } catch (error: unknown) {
          if (!isNotFoundFsError(error)) throw error
        }
      }
    }
    try {
      await fs.deleteFile(directory, undefined, signal)
    } catch (error: unknown) {
      if (!isNotRegularFileFsError(error) && !isNotFoundFsError(error)) throw error
    }
  }

  return {
    async readFile(path, readOptions) {
      const { encoding, signal } = normalizeReadOptions(readOptions)
      try {
        const target = await fs.resolve(path, { cwd, signal })
        if (isUtf8(encoding)) return await fs.readText(target, signal)
        const bytes = await fs.readBytes(target, signal, MAX_READ_BYTES)
        const buffer = Buffer.from(bytes)
        if (encoding === undefined || encoding === null || encoding === 'buffer') return buffer
        return buffer.toString(encoding as BufferEncoding)
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async writeFile(path, data, writeOptions) {
      const signal = writeOptions !== null && typeof writeOptions === 'object'
        ? writeOptions.signal
        : undefined
      try {
        const target = await fs.resolve(path, { cwd, signal })
        if (typeof data === 'string') {
          await fs.writeText(target, data, undefined, signal)
        } else if (data instanceof Uint8Array) {
          await fs.writeBytes(target, data, undefined, signal)
        } else {
          throw new TypeError('fsPromises.writeFile: data must be a string or Uint8Array')
        }
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async stat(path, statOptions) {
      const signal = statOptions?.signal
      try {
        const { info } = await statOf(path, signal)
        return makeStats(info.type, info.size ?? 0)
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async lstat(path, statOptions) {
      const signal = statOptions?.signal
      try {
        const info = await fs.lstat(path, { cwd }, signal)
        if (info === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, lstat '${path}'`)
        return makeStats(info.type, info.size ?? 0)
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async readdir(path, readdirOptions) {
      const withFileTypes = readdirOptions?.withFileTypes === true
      const signal = readdirOptions?.signal
      try {
        const target = await fs.resolve(path, { cwd, signal })
        const entries = await fs.listDir(target, signal)
        if (!withFileTypes) return entries.map(entry => entry.name)
        return entries.map(entry => makeDirent(entry, target.displayPath))
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async mkdir(path, mkdirOptions) {
      const recursive = mkdirOptions?.recursive === true
      const signal = mkdirOptions?.signal
      try {
        const target = await fs.resolve(path, { cwd, signal })
        const existing = await fs.stat(target, signal)
        if (existing !== undefined) {
          if (existing.type === 'directory' && recursive) return
          throw nodeError('EEXIST', `EEXIST: file already exists, mkdir '${path}'`)
        }
        if (hooks?.mkdir !== undefined) {
          await hooks.mkdir(fs.processPath(target), { recursive, signal })
          return
        }
        const canonical = fs.processPath(target)
        if (!recursive) {
          const parentPath = pathApi.dirname(canonical)
          if (parentPath !== canonical) {
            const parentTarget = await fs.resolve(parentPath, { cwd, signal })
            const parent = await fs.stat(parentTarget, signal)
            if (parent === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, mkdir '${path}'`)
            if (parent.type !== 'directory') throw nodeError('ENOTDIR', `ENOTDIR: not a directory, mkdir '${path}'`)
          }
        }
        // dsh-fs has no mkdir primitive. The write path creates missing parent
        // directories on both local and SFTP backends, so publish a transient
        // marker file in the requested directory and remove it again.
        const markerPath = pathApi.join(canonical, `.dsh-mkdir-${randomUUID()}`)
        const markerTarget = await fs.resolve(markerPath, { cwd, signal })
        try {
          await fs.writeText(markerTarget, '', undefined, signal)
        } finally {
          try {
            await fs.deleteFile(markerTarget, undefined, signal)
          } catch (cleanupError: unknown) {
            if (!isNotFoundFsError(cleanupError)) throw cleanupError
          }
        }
        const created = await fs.stat(target, signal)
        if (created === undefined || created.type !== 'directory') {
          throw nodeError('EIO', `EIO: failed to create directory '${path}'`)
        }
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async rm(path, rmOptions) {
      const recursive = rmOptions?.recursive === true
      const force = rmOptions?.force === true
      const signal = rmOptions?.signal
      try {
        const target = await fs.resolve(path, { cwd, signal })
        const info = await fs.stat(target, signal)
        if (info === undefined) {
          if (force) return
          throw nodeError('ENOENT', `ENOENT: no such file or directory, rm '${path}'`)
        }
        if (info.type === 'directory') {
          if (!recursive) throw nodeError('EISDIR', `EISDIR: illegal operation on a directory, rm '${path}'`)
          if (hooks?.rmdir !== undefined) {
            await hooks.rmdir(fs.processPath(target), { recursive: true, signal })
            return
          }
          await removeTree(target, signal)
          return
        }
        try {
          await fs.deleteFile(target, undefined, signal)
        } catch (error: unknown) {
          if (force && isNotFoundFsError(error)) return
          throw error
        }
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async rename(oldPath, newPath) {
      try {
        const source = await fs.resolve(oldPath, { cwd })
        const destination = await fs.resolve(newPath, { cwd })
        if (fs.processPath(source) === fs.processPath(destination)) return
        const info = await fs.stat(source)
        if (info === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, rename '${oldPath}'`)
        if (info.type === 'directory') throw nodeError('EISDIR', `EISDIR: illegal operation on a directory, rename '${oldPath}'`)
        try {
          const outcome = await fs.moveFile(source, destination, {})
          if (!outcome.sourceDeleted) {
            throw nodeError('EIO', `EIO: renamed '${oldPath}' but failed to remove the source: ${outcome.sourceFailure.message}`)
          }
        } catch (moveError: unknown) {
          // `moveFile` carries text; binary files report FS_NOT_TEXT. Fall back
          // to an exact-byte copy + delete so fs.rename works for any file.
          const code = (moveError as { code?: unknown } | null)?.code
          if (code !== 'FS_NOT_TEXT') throw moveError
          const bytes = await fs.readBytes(source, undefined, MAX_READ_BYTES)
          await fs.writeBytes(destination, bytes)
          await fs.deleteFile(source)
        }
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async realpath(path) {
      try {
        const target = await fs.resolve(path, { cwd })
        const info = await fs.stat(target)
        if (info === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, realpath '${path}'`)
        return fs.processPath(target)
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },

    async access(path, _mode) {
      try {
        const target = await fs.resolve(path, { cwd })
        const info = await fs.stat(target)
        if (info === undefined) throw nodeError('ENOENT', `ENOENT: no such file or directory, access '${path}'`)
      } catch (error: unknown) {
        throw fsErrorToNodeErrno(error)
      }
    },
  }
}
