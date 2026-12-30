/**
 * Remote filesystem provider for the `ctx.fs` capability seam: paths,
 * contents, and atomic staging files live on the remote host, reached through
 * the dsh-ssh engine's SFTP/exec primitives. Ported and adapted from
 * UynajGI/dsh-ssh (MIT, https://github.com/UynajGI/dsh-ssh) — the seam
 * contract (targets, versions, atomic writes, CRLF handling, canonical path
 * resolution) is preserved; the connection owner is replaced by the shared
 * SshEngine and the working directory follows the mode store's remote root.
 *
 * @module dsh-hardssh/remote-fs
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SshEngine } from '../ssh/engine.ts'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsMoveSourceFailure,
  FsPathInfo,
  FsTarget,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks } from '@deepseek-ai/dsh-fs-patch'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { WorkspaceState } from '../protocol.ts'
import { quoteShellArg } from './environment.ts'
import { SftpMetadataCache } from '../ssh/sftp/cache.ts'

const BINARY_SAMPLE_BYTES = 8192
/** Hard cap on a whole-file `readText` (default reads are bounded so no
 *  caller can force an unbounded `Buffer.concat` of a huge remote file). */
const FULL_READ_MAX_BYTES = 32 * 1024 * 1024
/** Exclusive bound for the contextual-diff basis read; mirrors the local
 *  backend's `diffBasisMaxBytes` (an over-limit file skips the diff basis and
 *  falls back to a whole-file diff instead of failing the write). */
const DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
/** Adaptive polling watcher: 1.5s initial, 1s active, backoff to 5s idle. */
const WATCH_INITIAL_MS = 1_500
const WATCH_ACTIVE_MS = 1_000
const WATCH_IDLE_MS = 5_000
/** Upper bound on concurrent per-target watchers for one SSH backend. */
const MAX_WATCHERS = 32

/** Shape of one remote stat the provider works with (engine-normalized). */
interface RemoteStats {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  size: number
  mtime: number
  mode: number
}

function assertNotAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted === true) throw new FsError(`${operation} aborted`, 'FS_ABORTED')
}

function normalizeLineEndings(value: string): string {
  return value.replaceAll('\r\n', '\n')
}

function detectsCrlf(value: string): boolean {
  const sample = value.slice(0, 4096)
  const crlf = sample.split('\r\n').length - 1
  const lf = sample.split('\n').length - 1 - crlf
  return crlf > lf
}

function restoreLineEndings(value: string, crlf: boolean): string {
  return crlf ? normalizeLineEndings(value).replaceAll('\n', '\r\n') : value
}

function decodeText(bytes: Uint8Array, displayPath: string): string {
  if (bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) {
    throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error: unknown) {
    throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
  }
}

function entryType(stats: RemoteStats): FsInfo['type'] {
  if (stats.isFile()) return 'file'
  if (stats.isDirectory()) return 'directory'
  return 'other'
}

function entryVersion(stats: RemoteStats, path: string): ReturnType<typeof FsVersion> {
  return FsVersion(`ssh:${createHash('sha256').update(JSON.stringify([path, stats.size, stats.mtime, stats.mode])).digest('hex')}`)
}

function mapError(error: unknown, operation: string, displayPath: string, signal?: AbortSignal): FsError {
  if (error instanceof FsError) return error
  if (signal?.aborted === true) return new FsError(`${operation} aborted`, 'FS_ABORTED', { cause: error })
  const code = String((error as { code?: unknown }).code ?? '')
  const message = String(error)
  if (/NO_SUCH_FILE|ENOENT|no such file|does not exist/i.test(`${code} ${message}`)) {
    return new FsError(`cannot ${operation} "${displayPath}": not found`, 'FS_NOT_FOUND', { cause: error })
  }
  if (/PERMISSION_DENIED|EACCES|permission denied/i.test(`${code} ${message}`)) {
    return new FsError(`cannot ${operation} "${displayPath}": permission denied`, 'FS_PERMISSION_DENIED', { cause: error })
  }
  return new FsError(`cannot ${operation} "${displayPath}": ${message}`, 'FS_IO_ERROR', { cause: error })
}

/** True for transport-loss errors where a non-idempotent write has unknown outcome. */
function isDisconnectOutcome(error: unknown): boolean {
  const code = String((error as { code?: unknown } | undefined)?.code ?? '')
  const message = error instanceof Error ? error.message : String(error)
  return /not connected|connection (?:lost|closed|reset)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|channel closed/i.test(`${code} ${message}`)
}

function disconnectedOutcome(error: unknown, operation: string, displayPath: string): FsError {
  const wrapped = new FsError(
    `cannot ${operation} "${displayPath}": remote connection lost after the operation may have been sent; outcome unknown`,
    'FS_IO_ERROR',
    { cause: error },
  )
  Object.defineProperty(wrapped, 'code', { value: 'REMOTE_DISCONNECTED_OUTCOME_UNKNOWN', enumerable: true, configurable: true })
  return wrapped
}

function literalEdit(content: string, request: FsEditRequest, displayPath: string): string {
  const oldString = normalizeLineEndings(request.oldString)
  const newString = normalizeLineEndings(request.newString)
  if (oldString.length === 0) {
    throw new FsError(`cannot edit "${displayPath}": old_string must be non-empty`, 'FS_EDIT_NOT_FOUND')
  }
  let matches = 0
  let offset = 0
  while (true) {
    const found = content.indexOf(oldString, offset)
    if (found < 0) break
    matches += 1
    offset = found + oldString.length
  }
  if (matches === 0) throw new FsError(`cannot edit "${displayPath}": old_string was not found`, 'FS_EDIT_NOT_FOUND')
  if (!request.replaceAll && matches !== 1) {
    throw new FsError(`cannot edit "${displayPath}": old_string matched ${matches} times`, 'FS_AMBIGUOUS_EDIT')
  }
  return request.replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString)
}

/** Whether one SFTP/exec error means "path absent". */
function isNotFound(error: unknown): boolean {
  const code = String((error as { code?: unknown }).code ?? '')
  const message = String(error)
  return /NO_SUCH_FILE|ENOENT|no such file|does not exist/i.test(`${code} ${message}`)
}

/**
 * Remote filesystem backend over the dsh-ssh engine. The working directory
 * follows the mode store: relative paths resolve against the resolved remote
 * root; a POSIX-absolute cwd override is honored; local (Windows) cwds are
 * ignored so the model's relative-path habit keeps working remotely.
 */
export class SshFileSystem extends FileSystem {
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly watchers = new Set<() => void>()
  /** Short-TTL read metadata cache (1.5s, max 2000 entries); writes invalidate. */
  private readonly metadataCache = new SftpMetadataCache()
  /** When set, every resolved target must stay under this root (the SSH
   *  workspace's `location.root`). Absent for the legacy/global SSH seam,
   *  which intentionally addresses the whole host. */
  private readonly confineRoot: string | undefined

  constructor(
    ctx: Context,
    private readonly engine: SshEngine,
    private readonly getState: () => WorkspaceState,
    confineRoot?: string,
  ) {
    super(ctx)
    this.confineRoot = confineRoot === undefined ? undefined : posix.normalize(confineRoot)
    if (typeof engine.onConnectionState === 'function') {
      const unsubscribe = engine.onConnectionState((alias, state) => {
        if (state === 'disconnected' || state === 'reconnecting') {
          this.metadataCache.invalidateAlias(alias)
        }
      })
      ctx.effect(() => () => {
        unsubscribe()
        this.metadataCache.clear()
      }, 'dsh-hardssh: remote-fs metadata cache')
    }
  }

  /** Root-confinement gate for the workspace capability: reject any canonical
   *  path that escapes `confineRoot` (including via an in-root symlink whose
   *  realpath lands outside). Mirrors the local provider's fail-closed rule.
   *
   *  `code` is what the caller sees, and it differs by CALL SITE:
   *  - the LEXICAL check on a caller-supplied path answers `FS_NOT_FOUND`:
   *    "outside this workspace" is an absence, and the harness walks UP from the
   *    session cwd probing `<dir>/.git`, where only FS_NOT_FOUND means "keep
   *    walking" — any other code aborts the whole run. (Same reasoning as
   *    `refuseUnownedAnchorPath` in fs.ts, which was changed for exactly this
   *    walk.) Without it, a bound session on Linux/macOS aborted as soon as the
   *    walk stepped above the client's `~/.dsh`, because those ancestors are
   *    POSIX-absolute and therefore looked like server paths.
   *  - the CANONICAL check stays `FS_IO_ERROR`: a symlink that resolves out of
   *    the root is a refusal, not an absence.
   *  The message is identical either way, so the reason stays self-explanatory. */
  private confine(path: string, code: 'FS_IO_ERROR' | 'FS_NOT_FOUND' = 'FS_IO_ERROR'): string {
    if (this.confineRoot === undefined) return path
    const root = this.confineRoot.endsWith('/') ? this.confineRoot : `${this.confineRoot}/`
    if (path !== this.confineRoot && !path.startsWith(root)) {
      throw new FsError(`workspace.ssh-outside-root: '${path}' is outside '${this.confineRoot}'`, code)
    }
    return path
  }

  private invalidateMetadata(...paths: string[]): void {
    const alias = this.getState().alias
    if (alias === undefined) return
    for (const path of paths) this.metadataCache.invalidatePath(alias, path)
  }

  /**
   * Enforce a caller's SandboxExecutionPolicy on the canonical REMOTE path.
   * Pure SSH2 has no OS-level sandbox, so file-level writes are enforced here
   * explicitly instead of silently dropping the policy.
   */
  private enforceSandboxPolicy(path: string, policy: SandboxExecutionPolicy | undefined): void {
    if (policy === undefined || policy.mode === 'danger-full-access') return
    if (policy.mode === 'read-only') {
      throw new FsError(`cannot mutate "${path}": denied under read-only mode`, 'FS_SANDBOX_DENIED')
    }
    if (policy.mode === 'workspace-write') {
      const candidate = posix.resolve(path)
      const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].filter(root => root !== '')
      const allowed = roots.some((root) => {
        const normalized = posix.resolve(root)
        return candidate === normalized
          || (normalized === '/' ? candidate.startsWith('/') : candidate.startsWith(`${normalized}/`))
      })
      if (!allowed) {
        throw new FsError(`cannot mutate "${path}": outside writable roots`, 'FS_SANDBOX_DENIED')
      }
    }
  }

  /** The active remote execution world (throws when not in remote mode). */
  private current(): { alias: string; remoteRoot: string } {
    const state = this.getState()
    if (state.mode !== 'remote' || state.alias === undefined) {
      throw new FsError('not in remote mode — switch the GUI to SSH mode first', 'FS_IO_ERROR')
    }
    if (state.remoteRoot === undefined) {
      throw new FsError('remote workspace root is not set', 'FS_IO_ERROR')
    }
    return { alias: state.alias, remoteRoot: state.remoteRoot }
  }

  /**
   * Resolve the working directory for a path: a POSIX-absolute cwd wins;
   * anything else (relative or a local Windows path) falls back to the
   * remote root.
   */
  resolveRemoteCwd(cwd: string | undefined): string {
    if (cwd !== undefined && posix.isAbsolute(cwd)) return cwd
    return this.current().remoteRoot
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    assertNotAborted(opts?.signal, 'resolve')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const displayPath = posix.resolve(this.resolveRemoteCwd(opts?.cwd), path)
    try {
      // Refuse a lexically-outside path before spending an SFTP round-trip on it
      // (and so the answer does not depend on whether it exists remotely). The
      // confinement check below still runs on the CANONICAL target, which is
      // what catches a symlink that resolves out of the root.
      this.confine(displayPath, 'FS_NOT_FOUND')
      const targetKey = await this.canonicalPath(displayPath, opts?.signal)
      assertNotAborted(opts?.signal, 'resolve')
      // Root confinement is checked on the CANONICAL target so a symlink that
      // escapes the workspace root fails closed instead of being followed.
      this.confine(targetKey)
      return { targetKey: FsTargetKey(targetKey), displayPath }
    } catch (error: unknown) {
      throw mapError(error, 'resolve', displayPath, opts?.signal)
    }
  }

  override processPath(target: FsTarget): string {
    return this.confine(String(target.targetKey))
  }

  /** A remote world cannot read a host (client) path directly. */
  override processPathFromHostPath(_hostPath: string): string | undefined {
    return undefined
  }

  override fileUrl(target: FsTarget): string {
    const path = this.processPath(target)
    if (!posix.isAbsolute(path)) throw new Error(`fs-ssh: expected an absolute process path: ${JSON.stringify(path)}`)
    return `file://${path.split('/').map(segment => encodeURIComponent(segment)).join('/')}`
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const relative = posix.relative(this.processPath(parent), this.processPath(child))
    return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    assertNotAborted(signal, 'stat')
    const targetPath = String((await this.canonicalTarget(target, signal)).targetKey)
    const stats = await this.probe(targetPath, target.displayPath, signal)
    if (stats === undefined) return undefined
    return {
      version: entryVersion(stats, targetPath),
      type: entryType(stats),
      ...(stats.isFile() ? { size: stats.size } : {}),
    }
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    assertNotAborted(signal, 'lstat')
    if (path.trim().length === 0) throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const displayPath = posix.resolve(this.resolveRemoteCwd(opts?.cwd), path)
    const { alias } = this.current()
    try {
      this.confine(displayPath)
      const cached = this.metadataCache.get<FsPathInfo>(alias, 'lstat', displayPath)
      if (cached !== undefined) return cached
      const info = await this.engine.lstat(alias, displayPath, signal)
      assertNotAborted(signal, 'lstat')
      if (info === undefined) return undefined
      const type = info.type === 'symlink' ? 'symlink' as const : info.type === 'directory' ? 'directory' as const : info.type === 'file' ? 'file' as const : 'other' as const
      const result: FsPathInfo = {
        version: entryVersion(this.asStats({ type: info.type, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode }), displayPath),
        type,
        ...(type === 'file' ? { size: info.size } : {}),
      }
      this.metadataCache.set(alias, 'lstat', displayPath, result)
      return result
    } catch (error: unknown) {
      if (isNotFound(error)) return undefined
      throw mapError(error, 'lstat', displayPath, signal)
    }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const info = await this.requireRegular(target, signal)
    if (info.size !== undefined && info.size > FULL_READ_MAX_BYTES) {
      throw new FsError(`cannot read "${target.displayPath}": ${info.size} bytes exceeds the ${FULL_READ_MAX_BYTES}-byte read limit`, 'FS_TOO_LARGE')
    }
    const bytes = await this.readBytesRaw(target, signal, FULL_READ_MAX_BYTES)
    assertNotAborted(signal, 'read')
    return decodeText(bytes, target.displayPath)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const info = await this.requireRegular(target, signal)
    if (info.size !== undefined && info.size > maxBytes) {
      throw new FsError(`cannot read "${target.displayPath}": ${info.size} bytes exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
    }
    const bytes = await this.readBytesRaw(target, signal, maxBytes)
    assertNotAborted(signal, 'read')
    return bytes
  }

  /** DSH 0.1.5 byte-window contract. Deliberately omits `override`: the
   *  earliest compatibility set does not declare this method, while adding an
   *  extra method remains source-compatible and the rc base class requires it. */
  async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (!Number.isSafeInteger(range.offset) || range.offset < 0) throw new FsError('read offset must be a non-negative safe integer', 'FS_NOT_FOUND')
    if (!Number.isSafeInteger(range.length) || range.length < 0) throw new FsError('read length must be a non-negative safe integer', 'FS_NOT_FOUND')
    if (!Number.isSafeInteger(range.offset + range.length)) throw new FsError('read byte range must stay within safe integer bounds', 'FS_TOO_LARGE')

    let stream: import('node:stream').Readable | undefined
    try {
      const safeTarget = await this.canonicalTarget(target, signal)
      await this.requireRegular(safeTarget, signal)
      if (range.length === 0) return new Uint8Array(0)
      const { alias } = this.current()
      stream = await this.engine.readStream(alias, String(safeTarget.targetKey), signal, range)
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of stream) {
        assertNotAborted(signal, 'read')
        const buffer = Buffer.from(chunk as Uint8Array)
        const remaining = range.length - bytes
        if (remaining <= 0) break
        const accepted = buffer.length <= remaining ? buffer : buffer.subarray(0, remaining)
        chunks.push(accepted)
        bytes += accepted.length
      }
      assertNotAborted(signal, 'read')
      return Buffer.concat(chunks, bytes)
    } catch (error: unknown) {
      throw mapError(error, 'read', target.displayPath, signal)
    } finally {
      if (stream !== undefined && !stream.destroyed) stream.destroy()
    }
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const filesystem = this
    const displayPath = target.displayPath
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<string> {
        let stream: import('node:stream').Readable | undefined
        let onAbort: (() => void) | undefined
        const decoder = new TextDecoder('utf-8', { fatal: true })
        let sampledBytes = 0
        try {
          // Acquire both the stat/read lease lazily: merely receiving the
          // iterable owns no network resource. Every iterator owns and closes
          // its own stream, including break/throw/abort paths.
          const safeTarget = await filesystem.canonicalTarget(target, signal)
          await filesystem.requireRegular(safeTarget, signal)
          const { alias } = filesystem.current()
          stream = await filesystem.engine.readStream(alias, String(safeTarget.targetKey), signal)
          if (signal !== undefined) {
            onAbort = () => { try { stream?.destroy(signal.reason instanceof Error ? signal.reason : undefined) } catch { /* already closed */ } }
            signal.addEventListener('abort', onAbort, { once: true })
            if (signal.aborted) onAbort()
          }
          for await (const chunk of stream) {
            assertNotAborted(signal, 'read')
            const bytes = Buffer.from(chunk as Uint8Array)
            if (sampledBytes < BINARY_SAMPLE_BYTES) {
              const sample = bytes.subarray(0, BINARY_SAMPLE_BYTES - sampledBytes)
              if (sample.includes(0)) throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
              sampledBytes += sample.length
            }
            try {
              const text = decoder.decode(bytes, { stream: true })
              if (text.length > 0) yield text
            } catch (error: unknown) {
              throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
            }
          }
          // destroy() may end quietly when AbortSignal.reason is not an Error;
          // classification must still come from the caller-owned signal.
          assertNotAborted(signal, 'read')
          try {
            decoder.decode()
          } catch (error: unknown) {
            throw new FsError(`cannot read "${displayPath}": invalid UTF-8 text`, 'FS_NOT_TEXT', { cause: error })
          }
        } catch (error: unknown) {
          throw mapError(error, 'read', displayPath, signal)
        } finally {
          if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
          if (stream !== undefined && !stream.destroyed) stream.destroy()
        }
      },
    }
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const safeTarget = await this.canonicalTarget(target, signal)
    const info = await this.stat(safeTarget, signal)
    if (info === undefined) throw new FsError(`cannot list "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'directory') throw new FsError(`cannot list "${target.displayPath}": not a directory`, 'FS_NOT_DIRECTORY')
    const { alias } = this.current()
    try {
      const listKey = String(safeTarget.targetKey)
      const cached = this.metadataCache.get<FsDirEntry[]>(alias, 'list', listKey)
      if (cached !== undefined) return cached
      const listed = await this.engine.ls(alias, String(safeTarget.targetKey), signal)
      assertNotAborted(signal, 'list')
      const displayPaths = listed.map(entry => posix.join(target.displayPath, entry.name))
      // One batch SFTP pass instead of one `realpath` exec per entry (P1-26);
      // symlink canonicalization is kept — target keys stay jail-safe.
      let canonicalPaths: Array<string | undefined>
      try {
        canonicalPaths = await this.engine.realpaths(alias, displayPaths, signal)
      } catch (error: unknown) {
        // One dangling/unresolvable entry must not make the whole directory
        // unreadable. Resolve independently and later drop only the entries
        // that still fail (never expose an escaped symlink target).
        if (signal?.aborted === true) throw error
        canonicalPaths = []
        for (const displayPath of displayPaths) {
          assertNotAborted(signal, 'list')
          try {
            const [resolved] = await this.engine.realpaths(alias, [displayPath], signal)
            canonicalPaths.push(resolved)
          } catch (entryError: unknown) {
            if (signal?.aborted) throw entryError
            canonicalPaths.push(undefined)
          }
        }
      }
      const entries: FsDirEntry[] = []
      for (let i = 0; i < listed.length; i += 1) {
        const entry = listed[i]!
        const displayPath = displayPaths[i]!
        const canonical = canonicalPaths[i]
        // A failed realpath or an out-of-root symlink target is skipped, not
        // fatal; the listing simply omits an entry we cannot address safely.
        if (canonical === undefined) continue
        try {
          this.confine(canonical)
        } catch (error: unknown) {
          if (error instanceof FsError) continue
          throw error
        }
        const stats = this.asStats({
          type: entry.type === 'dir' ? 'directory' : entry.type === 'file' ? 'file' : 'other',
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          mode: entry.mode ?? 0o600,
        })
        entries.push({
          name: entry.name,
          type: entryType(stats),
          target: { targetKey: FsTargetKey(canonical), displayPath },
          version: entryVersion(stats, canonical),
          ...(entry.type === 'file' ? { size: entry.size } : {}),
        })
      }
      const sorted = entries.sort((left, right) => left.name.localeCompare(right.name))
      this.metadataCache.set(alias, 'list', listKey, sorted)
      return sorted
    } catch (error: unknown) {
      throw mapError(error, 'list', target.displayPath, signal)
    }
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    target = await this.canonicalTarget(target, signal)
    const targetPath = this.processPath(target)
    this.enforceSandboxPolicy(String(target.targetKey), sandboxPolicy)
    return this.withLock(targetPath, () => this.writeTextLocked(target, content, expected, signal))
  }

  /** Body of writeText, callable by moveFile while both paths are already locked. */
  private async writeTextLocked(
    target: FsTarget,
    content: string,
    expected: FsWriteIntent | undefined,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    const existing = await this.probe(String(target.targetKey), target.displayPath, signal)
    if (existing !== undefined && !existing.isFile()) {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    this.checkWriteIntent(existing, expected, target)
    const before = existing === undefined ? null : await this.readForDiff(target, signal)
    const version = await this.writeAtomic(target, content, existing, expected?.kind === 'createIfAbsent', signal)
    return {
      operation: existing === undefined ? 'create' : 'update',
      version,
      before,
      after: normalizeLineEndings(content),
    }
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    target = await this.canonicalTarget(target, signal)
    const targetPath = this.processPath(target)
    this.enforceSandboxPolicy(String(target.targetKey), sandboxPolicy)
    return this.withLock(targetPath, async () => {
      const existing = await this.probe(String(target.targetKey), target.displayPath, signal)
      if (existing === undefined) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (!existing.isFile()) {
        throw new FsError(`cannot edit "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && entryVersion(existing, String(target.targetKey)) !== expected.version) {
        throw new FsError(`cannot edit "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const raw = await this.readForEdit(target, signal)
      const before = normalizeLineEndings(raw)
      const after = literalEdit(before, edit, target.displayPath)
      const storage = restoreLineEndings(after, detectsCrlf(raw))
      const version = await this.writeAtomic(target, storage, existing, false, signal)
      return { version, before, after }
    })
  }

  /** Exact-byte write: no decoding, no newline normalization, no diff basis. */
  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const safe = await this.canonicalTarget(target, signal)
    const targetPath = this.processPath(safe)
    this.enforceSandboxPolicy(String(safe.targetKey), sandboxPolicy)
    return this.withLock(targetPath, async () => {
      const existing = await this.probe(String(safe.targetKey), safe.displayPath, signal)
      if (existing !== undefined && !existing.isFile()) {
        throw new FsError(`cannot write "${safe.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      this.checkWriteIntent(existing, expected, safe)
      const version = await this.writeAtomic(safe, data, existing, expected?.kind === 'createIfAbsent', signal)
      return { operation: existing === undefined ? 'create' : 'update', version }
    })
  }

  /** Apply parsed hunks to LF-normalized text and restore the stored line endings. */
  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const safe = await this.canonicalTarget(target, signal)
    const targetPath = this.processPath(safe)
    this.enforceSandboxPolicy(String(safe.targetKey), sandboxPolicy)
    return this.withLock(targetPath, async () => {
      const existing = await this.probe(String(safe.targetKey), safe.displayPath, signal)
      if (existing === undefined) {
        throw new FsError(`cannot patch "${safe.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (!existing.isFile()) {
        throw new FsError(`cannot patch "${safe.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && entryVersion(existing, String(safe.targetKey)) !== expected.version) {
        throw new FsError(`cannot patch "${safe.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const raw = await this.readForEdit(safe, signal)
      const before = normalizeLineEndings(raw)
      const applied = applyHunks(before, hunks)
      if (!applied.ok) {
        throw new FsError(
          `cannot patch "${safe.displayPath}": hunk at line ${applied.failure.hunkLineNumber} (${applied.failure.stage}) did not match`,
          'FS_PATCH_MISMATCH',
        )
      }
      const after = applied.after
      const storage = restoreLineEndings(after, detectsCrlf(raw))
      const version = await this.writeAtomic(safe, storage, existing, false, signal)
      return { version, before, after }
    })
  }

  /** Guarded regular-file removal; returns a bounded LF text basis when available. */
  override async deleteFile(
    target: FsTarget,
    expected?: { version: ReturnType<typeof FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const safe = await this.canonicalTarget(target, signal)
    const targetPath = this.processPath(safe)
    this.enforceSandboxPolicy(String(safe.targetKey), sandboxPolicy)
    return this.withLock(targetPath, async () => {
      const existing = await this.probe(targetPath, safe.displayPath, signal)
      if (existing === undefined) {
        throw new FsError(`cannot delete "${safe.displayPath}": not found`, 'FS_NOT_FOUND')
      }
      if (!existing.isFile()) {
        throw new FsError(`cannot delete "${safe.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && entryVersion(existing, targetPath) !== expected.version) {
        throw new FsError(`cannot delete "${safe.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const before = existing.size <= DIFF_BASIS_MAX_BYTES ? await this.readForDiff(safe, signal) : null
      const { alias } = this.current()
      try {
        await this.engine.rm(alias, targetPath, false, signal)
      } catch (error: unknown) {
        if (isDisconnectOutcome(error)) throw disconnectedOutcome(error, 'delete', safe.displayPath)
        throw mapError(error, 'delete', safe.displayPath, signal)
      }
      this.invalidateMetadata(targetPath)
      return { before }
    })
  }

  /** Publish source text (optionally patched) at the destination, then remove the source. */
  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: ReturnType<typeof FsVersion> }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const src = await this.canonicalTarget(source, signal)
    const dst = await this.canonicalTarget(destination, signal)
    const srcPath = this.processPath(src)
    const dstPath = this.processPath(dst)
    this.enforceSandboxPolicy(String(src.targetKey), sandboxPolicy)
    this.enforceSandboxPolicy(String(dst.targetKey), sandboxPolicy)
    if (srcPath === dstPath) {
      throw new FsError(`cannot move "${source.displayPath}" onto itself`, 'FS_SAME_TARGET')
    }
    const [first, second] = srcPath < dstPath ? [srcPath, dstPath] : [dstPath, srcPath]
    return this.withLocks([first, second], async () => {
      const srcExisting = await this.probe(srcPath, src.displayPath, signal)
      if (srcExisting === undefined) {
        throw new FsError(`cannot move "${src.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      if (!srcExisting.isFile()) {
        throw new FsError(`cannot move "${src.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (options.expectedSource !== undefined && entryVersion(srcExisting, srcPath) !== options.expectedSource.version) {
        throw new FsError(`cannot move "${src.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
      const dstExisting = await this.probe(dstPath, dst.displayPath, signal)
      if (dstExisting !== undefined && !dstExisting.isFile()) {
        throw new FsError(`cannot move onto "${dst.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (options.expectedDestination !== undefined) {
        this.checkWriteIntent(dstExisting, options.expectedDestination, dst)
      }
      const raw = await this.readForEdit(src, signal)
      const crlf = detectsCrlf(raw)
      const sourceBefore = normalizeLineEndings(raw)
      let published = sourceBefore
      if (options.hunks !== undefined && options.hunks.length > 0) {
        const applied = applyHunks(sourceBefore, options.hunks)
        if (!applied.ok) {
          throw new FsError(
            `cannot patch "${src.displayPath}": hunk at line ${applied.failure.hunkLineNumber} (${applied.failure.stage}) did not match`,
            'FS_PATCH_MISMATCH',
          )
        }
        published = applied.after
      }
      const storage = restoreLineEndings(published, crlf)
      const destinationOutcome: FsWriteOutcome = await this.writeTextLocked(
        dst,
        storage,
        options.expectedDestination,
        signal,
      )
      const { alias } = this.current()
      try {
        await this.engine.rm(alias, srcPath, false, signal)
        this.invalidateMetadata(srcPath)
      } catch (error: unknown) {
        if (isDisconnectOutcome(error)) throw disconnectedOutcome(error, 'move', src.displayPath)
        const failure: FsMoveSourceFailure = {
          code: isNotFound(error) ? 'FS_NOT_FOUND' : 'FS_IO_ERROR',
          message: error instanceof Error ? error.message : String(error),
        }
        return { sourceBefore, destination: destinationOutcome, sourceDeleted: false, sourceFailure: failure }
      }
      return { sourceBefore, destination: destinationOutcome, sourceDeleted: true }
    })
  }

  /** Lightweight polling watcher for one target (2s first check, 5s when idle). */
  override async watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    assertNotAborted(signal, 'watch')
    if (this.watchers.size >= MAX_WATCHERS) {
      throw new FsError('too many active filesystem watchers on this SSH workspace', 'FS_IO_ERROR')
    }
    const safe = await this.canonicalTarget(target, signal)
    const readSignature = async (): Promise<string> => {
      this.invalidateMetadata(String(safe.targetKey))
      const info = await this.stat(safe, signal)
      if (info === undefined) return 'absent'
      if (info.type === 'directory') {
        try {
          const entries = await this.listDir(safe, signal)
          return `${info.version}|${entries.map(entry => `${entry.name}:${entry.version ?? ''}`).join('|')}`
        } catch {
          return info.version
        }
      }
      return info.version
    }
    let signature = await readSignature()
    let closed = false
    let timer: NodeJS.Timeout | undefined
    let interval = WATCH_INITIAL_MS
    const close = (): void => {
      if (closed) return
      closed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
      this.watchers.delete(closeWatcher)
    }
    const closeWatcher = (): void => { close() }
    const onAbort = (): void => { close() }
    const schedule = (): void => {
      if (closed) return
      timer = setTimeout(() => {
        timer = undefined
        void (async () => {
          if (closed) return
          try {
            const next = await readSignature()
            if (closed) return
            if (next !== signature) {
              signature = next
              interval = WATCH_ACTIVE_MS
              changed()
            } else {
              interval = WATCH_IDLE_MS
            }
          } catch (error: unknown) {
            if (closed) return
            changed(error instanceof Error ? error : new Error(String(error)))
            interval = WATCH_IDLE_MS
          }
          schedule()
        })()
      }, interval)
      timer.unref?.()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.watchers.add(closeWatcher)
    schedule()
    return async () => { close() }
  }

  private async withLock<T>(targetKey: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(targetKey) ?? Promise.resolve()
    const run = prior.then(operation, operation)
    const tail = run.then(() => undefined, () => undefined)
    this.locks.set(targetKey, tail)
    try {
      return await run
    } finally {
      if (this.locks.get(targetKey) === tail) this.locks.delete(targetKey)
    }
  }

  /** Hold several per-path locks in canonical (lexicographic) order to avoid deadlock. */
  private async withLocks<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
    const unique = [...new Set(keys)].sort()
    const run = async (index: number): Promise<T> => {
      if (index >= unique.length) return operation()
      return this.withLock(unique[index]!, () => run(index + 1))
    }
    return run(0)
  }

  private async canonicalTarget(target: FsTarget, signal?: AbortSignal): Promise<FsTarget> {
    const canonical = await this.canonicalPath(String(target.targetKey), signal)
    this.confine(canonical)
    return { targetKey: FsTargetKey(canonical), displayPath: target.displayPath }
  }

  /**
   * Canonicalize over SFTP, not over a shell (P1-C). The previous
   * `realpath -mz … | base64 -w0` exec assumed GNU userland, so every resolve
   * on BSD/macOS/BusyBox hosts failed. `allowMissingLeaf` keeps the `-m`
   * semantics this call site needs (writes target paths that do not exist yet).
   */
  private async canonicalPath(path: string, signal?: AbortSignal): Promise<string> {
    const { alias } = this.current()
    const cached = this.metadataCache.get<string>(alias, 'realpath', path)
    if (cached !== undefined) return cached
    const canonical = await this.engine.canonicalRemotePath(alias, path, { allowMissingLeaf: true, signal })
    signal?.throwIfAborted()
    this.metadataCache.set(alias, 'realpath', path, canonical)
    return canonical
  }

  private async probe(path: string, displayPath: string, signal?: AbortSignal): Promise<RemoteStats | undefined> {
    assertNotAborted(signal, 'stat')
    const { alias } = this.current()
    try {
      const cached = this.metadataCache.get<RemoteStats>(alias, 'stat', path)
      if (cached !== undefined) return cached
      const info = await this.engine.stat(alias, path, signal)
      assertNotAborted(signal, 'stat')
      const result = this.asStats({ type: info.type, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode })
      this.metadataCache.set(alias, 'stat', path, result)
      return result
    } catch (error: unknown) {
      if (isNotFound(error)) return undefined
      throw mapError(error, 'stat', displayPath, signal)
    }
  }

  private async requireRegular(target: FsTarget, signal?: AbortSignal): Promise<FsInfo> {
    const info = await this.stat(target, signal)
    if (info === undefined) throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    return info
  }

  private async readBytesRaw(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const { alias } = this.current()
    try {
      const safeTarget = await this.canonicalTarget(target, signal)
      const data = await this.engine.readFile(alias, String(safeTarget.targetKey), maxBytes, signal)
      assertNotAborted(signal, 'read')
      if (data.content.length > maxBytes) {
        throw new FsError(`cannot read "${target.displayPath}": content exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE')
      }
      return data.content
    } catch (error: unknown) {
      throw mapError(error, 'read', target.displayPath, signal)
    }
  }

  private checkWriteIntent(existing: RemoteStats | undefined, expected: FsWriteIntent | undefined, target: FsTarget): void {
    if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    if (expected?.kind === 'replaceIfVersion') {
      if (existing === undefined || entryVersion(existing, String(target.targetKey)) !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
      }
    }
  }

  private async readForDiff(target: FsTarget, signal?: AbortSignal): Promise<string | null> {
    try {
      return normalizeLineEndings(decodeText(await this.readBytesRaw(target, signal, DIFF_BASIS_MAX_BYTES), target.displayPath))
    } catch (error: unknown) {
      // A non-text or over-limit prior file yields no contextual diff basis but
      // the write still succeeds (presentation falls back to a whole-file diff).
      if (error instanceof FsError && (error.code === 'FS_NOT_TEXT' || error.code === 'FS_TOO_LARGE')) return null
      throw mapError(error, 'read', target.displayPath, signal)
    }
  }

  private async readForEdit(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return decodeText(await this.readBytesRaw(target, signal, FULL_READ_MAX_BYTES), target.displayPath)
  }

  private async writeAtomic(
    target: FsTarget,
    content: string | Uint8Array,
    existing: RemoteStats | undefined,
    createIfAbsent: boolean,
    signal?: AbortSignal,
  ): Promise<ReturnType<typeof FsVersion>> {
    assertNotAborted(signal, 'write')
    const { alias } = this.current()
    const targetPath = String(target.targetKey)
    const stagingDirectory = posix.join(posix.dirname(targetPath), `.dsh-${randomUUID()}.tmp`)
    const temporary = posix.join(stagingDirectory, 'content')
    let stagingCreated = false
    let published = false
    let placeholderCreated = false
    try {
      await this.engine.mkdir(alias, stagingDirectory, signal)
      stagingCreated = true
      await this.engine.writeFile(alias, temporary, typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content), undefined, signal)
      assertNotAborted(signal, 'write')
      // Preserve the previous mode only when the server actually reported one.
      // SFTP reports mode 0 when the attribute is absent; chmod'ing 0000 would
      // make the published file unreadable.
      const mode = existing === undefined ? 0o600 : existing.mode & 0o7777
      if (mode !== 0) {
        const chmod = await this.engine.exec(alias, `chmod ${mode.toString(8)} -- ${quoteShellArg(temporary)}`, { timeoutMs: 10_000, signal })
        if (!chmod.success || chmod.exitCode !== 0) {
          throw new Error(chmod.stderr || `chmod failed with exit code ${chmod.exitCode}`)
        }
      }
      assertNotAborted(signal, 'write')
      if (createIfAbsent) {
        // POSIX-portable exclusive creation: `set -C` (noclobber) makes the
        // redirection fail atomically when the target exists, without GNU
        // `ln -T` (absent on BSD/BusyBox/macOS). We then publish the staged
        // content over the empty placeholder with an atomic rename.
        const publication = await this.engine.exec(
          alias,
          `if (set -C; : > ${quoteShellArg(targetPath)}) 2>/dev/null; then printf created; elif test -e ${quoteShellArg(targetPath)} || test -L ${quoteShellArg(targetPath)}; then printf exists; else exit 1; fi`,
          { timeoutMs: 10_000, signal },
        )
        if (!publication.success || publication.exitCode !== 0) {
          throw new Error(publication.stderr || `guarded create failed with exit code ${publication.exitCode}`)
        }
        if (publication.stdout.trim() === 'exists') {
          throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
        }
        if (publication.stdout.trim() !== 'created') throw new Error('guarded create returned an invalid publication result')
        placeholderCreated = true
      }
      await this.publishOverwrite(alias, temporary, targetPath, signal)
      published = true
      // Publication is the commit point. Cancellation after it must not report
      // rollback while the target already contains the new content.
      await this.removeStaging(stagingDirectory)
      stagingCreated = false
      this.invalidateMetadata(targetPath)
      const committed = await this.probe(targetPath, target.displayPath)
      if (committed === undefined) throw new FsError(`cannot write "${target.displayPath}": commit produced no file`, 'FS_IO_ERROR')
      return entryVersion(committed, targetPath)
    } catch (error: unknown) {
      let cleanupError: unknown
      if (placeholderCreated && !published) {
        // Never leave the empty exclusive placeholder behind after a failed
        // publish. Nothing else could have replaced it while we owned it.
        try { await this.engine.rm(alias, targetPath, false) } catch (cleanup) { cleanupError = cleanup }
      }
      if (stagingCreated) {
        try { await this.removeStaging(stagingDirectory) } catch (cleanup) { cleanupError = cleanup }
      }
      if (cleanupError !== undefined) {
        const state = published ? 'write was committed but staging cleanup failed' : 'write failed and staging cleanup also failed'
        throw new FsError(`cannot write "${target.displayPath}": ${state}`, 'FS_IO_ERROR', {
          cause: new AggregateError([error, cleanupError], state),
        })
      }
      if (published) {
        // Once publication succeeded, cancellation or a first transient cleanup
        // error cannot truthfully turn the operation into an uncommitted failure.
        const reconciled = await this.probe(targetPath, target.displayPath)
        if (reconciled !== undefined) return entryVersion(reconciled, targetPath)
        throw new FsError(`cannot write "${target.displayPath}": publication could not be reconciled`, 'FS_IO_ERROR', { cause: error })
      }
      if (isDisconnectOutcome(error)) throw disconnectedOutcome(error, 'write', target.displayPath)
      throw mapError(error, 'write', target.displayPath, signal)
    }
  }

  private async removeStaging(directory: string): Promise<void> {
    const { alias } = this.current()
    await this.engine.rm(alias, directory, true)
  }

  /** Publish the staged content over an existing target.
   *
   *  `SftpService.rename` prefers the posix-rename@openssh.com extension
   *  (atomic overwrite) and falls back to the standard SSH_FXP_RENAME. A
   *  server that refuses to replace an existing target on BOTH paths (a few
   *  non-OpenSSH implementations) would still fail, so the POSIX shell
   *  `mv -f` — a same-directory rename(2), i.e. an atomic overwrite — is the
   *  last resort, consistent with the existing `chmod` / noclobber placeholder
   *  shell workarounds on this publish path. */
  private async publishOverwrite(alias: string, temporary: string, targetPath: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.engine.rename(alias, temporary, targetPath, signal)
    } catch (sftpError: unknown) {
      const moved = await this.engine.exec(alias, `mv -f -- ${quoteShellArg(temporary)} ${quoteShellArg(targetPath)}`, { timeoutMs: 10_000, signal })
      if (!moved.success || moved.exitCode !== 0) {
        const detail = moved.stderr || `mv -f failed with exit code ${moved.exitCode}`
        throw new FsError(`cannot overwrite "${targetPath}": ${detail}`, 'FS_IO_ERROR', { cause: sftpError })
      }
    }
  }

  /** Normalize an engine stat/ls shape into the RemoteStats the helpers expect. */
  private asStats(info: { type: 'dir' | 'file' | 'other' | 'directory' | 'symlink'; size: number; mtimeMs: number; mode: number }): RemoteStats {
    const isDir = info.type === 'dir' || info.type === 'directory'
    const isFile = info.type === 'file'
    return {
      isFile: () => isFile,
      isDirectory: () => isDir,
      isSymbolicLink: () => info.type === 'symlink',
      size: info.size,
      mtime: Math.round(info.mtimeMs / 1000),
      mode: info.mode,
    }
  }
}

export default SshFileSystem
