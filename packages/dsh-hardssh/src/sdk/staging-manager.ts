/**
 * Local staging cache for remote files that must be handed to host-side tools
 * as a real local path (Office conversion, previews, attachments, ...).
 *
 * Layout:
 *   ~/.dsh/cache/hardssh-staging/<workspaceId>/<sha256(remotePath)[0..16]>/<safe basename>
 *
 * The hash directory avoids collisions between case-sensitive remote paths on
 * case-insensitive client filesystems. `syncBack()` can guard against remote
 * changes with a version comparison, and `dispose()` removes local copies.
 *
 * @module dsh-hardssh/sdk/staging-manager
 */
import { createHash, randomUUID } from 'node:crypto'
import * as localFs from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {
  StagedFileHandle,
  StageOptions,
  WorkspaceTarget,
} from '../runtime/types.ts'

const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024

/**
 * Paths that currently have at least one live staged handle in any manager.
 * Cleanup must not evict another workspace's active staging file merely
 * because that manager has not yet disposed its handle.
 */
const activeStagedPaths = new Map<string, number>()

function activeKey(localPath: string): string {
  const full = resolve(localPath)
  return process.platform === 'win32' ? full.toLowerCase() : full
}

function retainActivePath(localPath: string): void {
  const key = activeKey(localPath)
  activeStagedPaths.set(key, (activeStagedPaths.get(key) ?? 0) + 1)
}

function releaseActivePath(localPath: string): void {
  const key = activeKey(localPath)
  const remaining = (activeStagedPaths.get(key) ?? 0) - 1
  if (remaining > 0) activeStagedPaths.set(key, remaining)
  else activeStagedPaths.delete(key)
}

export type StagingDownload = (
  remotePath: string,
  localPath: string,
  options?: { signal?: AbortSignal },
) => Promise<void>

export type StagingUpload = (
  localPath: string,
  remotePath: string,
  options?: { signal?: AbortSignal },
) => Promise<void>

/** The subset of `WorkspaceTarget` the staging manager needs. */
export interface StagingManagerTarget {
  readonly workspaceId: string
  readonly root?: string
  readonly fs: WorkspaceTarget['fs']
  readonly transfer?: Pick<WorkspaceTarget['transfer'], 'downloadFile' | 'uploadFile'>
}

export interface StagingManagerOptions {
  /** Root of the staging cache; defaults to `~/.dsh/cache/hardssh-staging`. */
  stagingRoot?: string
  /** Total cache budget; least-recently-used released entries are evicted. */
  maxTotalBytes?: number
  /** Per-file default limit when `stageToLocalTemp` does not pass `maxBytes`. */
  defaultMaxBytes?: number
  /** Override for tests or custom transports. */
  download?: StagingDownload
  /** Override for tests or custom transports. */
  upload?: StagingUpload
  now?: () => number
}

export interface StagingEntryInfo {
  readonly localPath: string
  readonly remotePath: string
  readonly bytes: number
  readonly active: boolean
  readonly lastUsed: number
}

interface Entry {
  readonly localPath: string
  readonly remotePath: string
  bytes: number
  active: number
  lastUsed: number
}

interface ScannedFile {
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function asFsError(error: unknown, prefix: string): FsError {
  if (error instanceof FsError) return error
  const code = codeOf(error)
  if (code !== undefined && code.startsWith('FS_')) return error as FsError
  return new FsError(`${prefix}: ${messageOf(error)}`, 'FS_IO_ERROR', { cause: error })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new FsError('staging operation aborted', 'FS_ABORTED', { cause: signal.reason })
  }
}

/**
 * Turn an arbitrary remote path segment into a safe local filename. The hash
 * directory already guarantees uniqueness; this only avoids path traversal and
 * names Windows rejects.
 */
export function safeStagingBasename(remotePath: string): string {
  const trimmed = remotePath.replace(/[\\/]+$/u, '')
  const raw = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
  let safe = raw.replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^\.+$/u, '').replace(/[. ]+$/u, '')
  if (safe.length === 0) safe = 'file'
  if (safe.length > 128) {
    const dot = safe.lastIndexOf('.')
    const extension = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : ''
    safe = safe.slice(0, 128 - extension.length) + extension
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu.test(safe)) safe = `_${safe}`
  return safe
}

function safeSegment(value: string, fallback: string): string {
  let safe = value.replace(/[^A-Za-z0-9._-]/gu, '_').replace(/^\.+$/u, '').replace(/[. ]+$/u, '')
  if (safe.length === 0) safe = fallback
  if (safe.length > 128) safe = safe.slice(0, 128)
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu.test(safe)) safe = `_${safe}`
  return safe
}

/** The hash directory used for one remote path. */
export function stagingHash(remotePath: string): string {
  return createHash('sha256').update(remotePath).digest('hex').slice(0, 16)
}

async function safeUnlink(path: string): Promise<void> {
  try {
    await localFs.unlink(path)
  } catch (error: unknown) {
    if (codeOf(error) !== 'ENOENT') throw error
  }
}

async function pruneEmptyDirs(start: string, stopAt: string): Promise<void> {
  const stop = resolve(stopAt)
  let current = resolve(start)
  while (current !== stop && current.startsWith(`${stop}${sep}`)) {
    try {
      await localFs.rmdir(current)
    } catch {
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

async function scanFiles(root: string): Promise<ScannedFile[]> {
  const files: ScannedFile[] = []
  const stack: string[] = [root]
  while (stack.length > 0) {
    const directory = stack.pop() as string
    let entries: import('node:fs').Dirent[]
    try {
      entries = await localFs.readdir(directory, { withFileTypes: true })
    } catch (error: unknown) {
      if (codeOf(error) === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        try {
          const info = await localFs.stat(fullPath)
          files.push({ path: fullPath, bytes: info.size, mtimeMs: info.mtimeMs })
        } catch (error: unknown) {
          if (codeOf(error) !== 'ENOENT') throw error
        }
      }
    }
  }
  return files
}

/**
 * Manages staged local copies for one workspace. Instances are created by the
 * `WorkspaceTarget` implementation; callers normally use
 * `target.transfer.stageToLocalTemp()`.
 */
export class StagingManager {
  readonly stagingRoot: string
  readonly workspaceDir: string
  readonly maxTotalBytes: number
  readonly defaultMaxBytes: number
  private readonly download: StagingDownload
  private readonly upload: StagingUpload | undefined
  private readonly now: () => number
  private readonly entries = new Map<string, Entry>()
  private disposed = false

  constructor(
    private readonly target: StagingManagerTarget,
    options: StagingManagerOptions = {},
  ) {
    this.stagingRoot = resolve(options.stagingRoot ?? join(homedir(), '.dsh', 'cache', 'hardssh-staging'))
    this.workspaceDir = join(this.stagingRoot, safeSegment(target.workspaceId, 'workspace'))
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    this.defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_MAX_FILE_BYTES
    this.now = options.now ?? Date.now

    if (options.download !== undefined) {
      this.download = options.download
    } else if (target.transfer !== undefined) {
      this.download = (remotePath, localPath, transferOptions) =>
        target.transfer!.downloadFile(remotePath, localPath, { signal: transferOptions?.signal })
    } else {
      throw new Error('StagingManager requires a download implementation or target.transfer')
    }

    if (options.upload !== undefined) {
      this.upload = options.upload
    } else if (target.transfer !== undefined) {
      this.upload = (localPath, remotePath, transferOptions) =>
        target.transfer!.uploadFile(localPath, remotePath, { signal: transferOptions?.signal })
    } else {
      this.upload = undefined
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /** Snapshot of files currently tracked as active or still present on disk. */
  listEntries(): StagingEntryInfo[] {
    return [...this.entries.values()].map(entry => ({
      localPath: entry.localPath,
      remotePath: entry.remotePath,
      bytes: entry.bytes,
      active: entry.active > 0,
      lastUsed: entry.lastUsed,
    }))
  }

  /**
   * Download `remotePath` into the local staging cache. The remote file is
   * resolved through the workspace's `FileSystem` (so backend root confinement
   * applies) and its size and version are checked before bytes are pulled.
   */
  async stageToLocalTemp(remotePath: string, opts: StageOptions = {}): Promise<StagedFileHandle> {
    if (this.disposed) throw new FsError('staging manager has been disposed', 'FS_IO_ERROR')
    if (remotePath.length === 0) throw new FsError('cannot stage an empty remote path', 'FS_NOT_FOUND')
    throwIfAborted(opts.signal)
    const maxBytes = opts.maxBytes ?? this.defaultMaxBytes

    let resolved: FsTarget
    let info: Awaited<ReturnType<WorkspaceTarget['fs']['stat']>>
    try {
      resolved = await this.target.fs.resolve(remotePath, { cwd: this.target.root, signal: opts.signal })
      info = await this.target.fs.stat(resolved, opts.signal)
    } catch (error: unknown) {
      throw asFsError(error, `cannot stage "${remotePath}"`)
    }
    if (info === undefined) throw new FsError(`cannot stage "${remotePath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot stage "${remotePath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    if ((info.size ?? 0) > maxBytes) {
      throw new FsError(`cannot stage "${remotePath}": ${info.size ?? 0} bytes exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
    }

    const canonicalRemote = typeof this.target.fs.processPath === 'function'
      ? this.target.fs.processPath(resolved)
      : remotePath

    const hashDir = join(this.workspaceDir, stagingHash(canonicalRemote))
    const localPath = join(hashDir, safeStagingBasename(canonicalRemote))
    try {
      await localFs.mkdir(hashDir, { recursive: true, mode: 0o700 })
      await localFs.chmod(this.workspaceDir, 0o700)
      await localFs.chmod(hashDir, 0o700)
    } catch (error: unknown) {
      throw new FsError(`cannot prepare staging directory for "${remotePath}": ${messageOf(error)}`, 'FS_IO_ERROR', { cause: error })
    }

    let entry = this.entries.get(localPath)
    if (entry === undefined) {
      entry = { localPath, remotePath: canonicalRemote, bytes: info.size ?? 0, active: 1, lastUsed: this.now() }
      this.entries.set(localPath, entry)
    } else {
      entry.active += 1
    }
    retainActivePath(localPath)

    try {
      throwIfAborted(opts.signal)
      await this.download(canonicalRemote, localPath, { signal: opts.signal })
      const localInfo = await localFs.stat(localPath)
      if (!localInfo.isFile()) {
        throw new FsError(`cannot stage "${remotePath}": download did not produce a local file`, 'FS_IO_ERROR')
      }
      if (localInfo.size > maxBytes) {
        throw new FsError(`cannot stage "${remotePath}": ${localInfo.size} bytes exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
      }
      entry.bytes = localInfo.size
      await localFs.chmod(localPath, 0o600)
    } catch (error: unknown) {
      await this.releaseEntry(localPath)
      throw asFsError(error, `cannot stage "${remotePath}"`)
    }
    entry.lastUsed = this.now()

    // Best-effort cache trim; a cleanup hiccup must not discard a successful stage.
    await this.cleanup().catch(() => {})

    const version = String(info.version)
    const manager = this
    let currentVersion = version
    let handleDisposed = false
    let syncChain: Promise<unknown> = Promise.resolve()

    const syncBack = (syncOpts: { checkVersion?: boolean; signal?: AbortSignal } = {}): Promise<{ version: string }> => {
      const run = syncChain.then(async () => {
        if (handleDisposed || manager.disposed) {
          throw new FsError(`cannot sync "${remotePath}" back: staged file has been disposed`, 'FS_IO_ERROR')
        }
        throwIfAborted(syncOpts.signal)
        let localInfo: Awaited<ReturnType<typeof localFs.stat>>
        try {
          localInfo = await localFs.stat(localPath)
        } catch (error: unknown) {
          throw new FsError(`cannot sync "${remotePath}" back: local staged file is missing`, 'FS_NOT_FOUND', { cause: error })
        }
        if (!localInfo.isFile()) throw new FsError(`cannot sync "${remotePath}" back: local staged path is not a file`, 'FS_NOT_REGULAR_FILE')

        let remoteTarget: FsTarget
        try {
          remoteTarget = await manager.target.fs.resolve(canonicalRemote, { cwd: manager.target.root, signal: syncOpts.signal })
        } catch (error: unknown) {
          throw asFsError(error, `cannot sync "${remotePath}" back`)
        }

        if (syncOpts.checkVersion !== false) {
          let remoteInfo: Awaited<ReturnType<WorkspaceTarget['fs']['stat']>>
          try {
            remoteInfo = await manager.target.fs.stat(remoteTarget, syncOpts.signal)
          } catch (error: unknown) {
            if (codeOf(error) === 'FS_NOT_FOUND') {
              throw new FsError(`cannot sync "${remotePath}" back: remote file no longer exists`, 'FS_STALE_VERSION', { cause: error })
            }
            throw asFsError(error, `cannot sync "${remotePath}" back`)
          }
          if (remoteInfo === undefined || String(remoteInfo.version) !== currentVersion) {
            throw new FsError(`cannot sync "${remotePath}" back: remote file changed since it was staged`, 'FS_STALE_VERSION')
          }
        }

        throwIfAborted(syncOpts.signal)
        if (manager.upload === undefined) {
          throw new FsError(`cannot sync "${remotePath}" back: no upload implementation is available`, 'FS_IO_ERROR')
        }
        try {
          await manager.upload(localPath, canonicalRemote, { signal: syncOpts.signal })
        } catch (error: unknown) {
          throw asFsError(error, `cannot sync "${remotePath}" back`)
        }

        try {
          const refreshed = await manager.target.fs.resolve(canonicalRemote, { cwd: manager.target.root, signal: syncOpts.signal })
          const updated = await manager.target.fs.stat(refreshed, syncOpts.signal)
          if (updated === undefined) {
            throw new FsError(`cannot verify "${remotePath}" after syncBack: file not found`, 'FS_IO_ERROR')
          }
          currentVersion = String(updated.version)
        } catch (error: unknown) {
          throw asFsError(error, `cannot verify "${remotePath}" after syncBack`)
        }
        return { version: currentVersion }
      })
      syncChain = run.then(() => undefined, () => undefined)
      return run
    }

    const dispose = async (): Promise<void> => {
      if (handleDisposed) return
      handleDisposed = true
      await manager.releaseEntry(localPath)
    }

    const handle: StagedFileHandle = {
      localPath,
      remotePath: canonicalRemote,
      get version() { return currentVersion },
      syncBack,
      dispose,
    }
    return handle
  }

  /**
   * LRU-evict released cache files until the whole staging root is within the
   * configured total budget. Files with a live handle (in this manager) are
   * never evicted.
   */
  async cleanup(): Promise<void> {
    let files: ScannedFile[]
    try {
      files = await scanFiles(this.stagingRoot)
    } catch (error: unknown) {
      throw new FsError(`cannot scan staging cache: ${messageOf(error)}`, 'FS_IO_ERROR', { cause: error })
    }
    let total = files.reduce((sum, file) => sum + file.bytes, 0)
    if (total <= this.maxTotalBytes) return
    const active = new Set(activeStagedPaths.keys())
    for (const entry of this.entries.values()) {
      if (entry.active > 0) active.add(activeKey(entry.localPath))
    }
    const candidates = files
      .filter(file => !active.has(activeKey(file.path)))
      .sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path))
    for (const file of candidates) {
      if (total <= this.maxTotalBytes) break
      try {
        await localFs.unlink(file.path)
        total -= file.bytes
        await pruneEmptyDirs(dirname(file.path), this.stagingRoot)
      } catch (error: unknown) {
        if (codeOf(error) !== 'ENOENT') {
          // Keep going: one locked/vanished file should not prevent evicting others.
        }
      }
    }
  }

  /** Remove every staged file this manager owns and its workspace directory. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) {
      for (let index = 0; index < entry.active; index += 1) releaseActivePath(entry.localPath)
    }
    this.entries.clear()
    try {
      await localFs.rm(this.workspaceDir, { recursive: true, force: true })
    } catch (error: unknown) {
      throw new FsError(`cannot remove staging directory: ${messageOf(error)}`, 'FS_IO_ERROR', { cause: error })
    }
    await this.cleanup().catch(() => {})
  }

  private async releaseEntry(localPath: string): Promise<void> {
    const entry = this.entries.get(localPath)
    if (entry === undefined) return
    if (entry.active > 0) {
      entry.active -= 1
      releaseActivePath(localPath)
    }
    if (entry.active > 0) return
    this.entries.delete(localPath)
    await safeUnlink(localPath)
    await pruneEmptyDirs(dirname(localPath), this.stagingRoot)
  }
}
