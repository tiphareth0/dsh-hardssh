/** High-level SFTP operations: transfer, listing, read/write, mkdir, rm, rename. */

import type { Readable, Writable } from 'node:stream'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, posix, relative, resolve as resolvePath } from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { ClientLease } from '../connection/lease.ts'
import type { RemoteDirEntry, TransferProgress } from '../protocol.ts'
import {
  isMissingSftpError,
  SftpChannelPool,
  type SftpCacheEntry,
  type SftpClientAccess,
  type SftpClientOptions,
  type SftpOptions,
} from './channel.ts'

function readAccess(signal?: AbortSignal): SftpClientOptions {
  return { signal, retryPolicy: 'idempotent', attempts: 2 }
}

/** Symlink stat batch width. */
const SYMLINK_STAT_BATCH = 64

function walkLocalDir(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const stat = statSync(full)
      if (stat.isDirectory()) visit(full)
      else if (stat.isFile()) files.push(relative(root, full))
    }
  }
  visit(root)
  return files
}

/**
 * High-level SFTP operations built on the cached channel pool. The public
 * SftpService facade owns one instance through inheritance so existing method
 * callers and low-level test seams keep working.
 */
export class SftpOperations extends SftpChannelPool {
  constructor(
    protected readonly access: SftpClientAccess,
    sftpOpts: SftpOptions,
  ) {
    super(sftpOpts)
  }

  /** Upload one local file (or directory tree) to a remote path. */
  async upload(alias: string, localPath: string, remotePath: string, recursive: boolean, onProgress?: (progress: TransferProgress) => void, signal?: AbortSignal): Promise<{ bytes: number; files: number }> {
    if (!remotePath.startsWith('/')) {
      throw new Error(`remotePath must be an absolute path (got '${remotePath}')`)
    }
    const local = resolvePath(localPath)
    if (!existsSync(local)) throw new Error(`local path not found: '${localPath}'`)
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const stat = statSync(local)
      const ensured = new Set<string>()
      const ensureDir = async (dir: string): Promise<void> => {
        const key = dir.replace(/\/+$/, '') || '/'
        if (ensured.has(key)) return
        await this.ensureRemoteDir(sftp, key)
        ensured.add(key)
      }
      let files: string[]
      if (stat.isDirectory()) {
        if (!recursive) throw new Error(`'${localPath}' is a directory —enable recursive upload`)
        files = walkLocalDir(local)
        await ensureDir(remotePath)
      } else {
        files = ['']
        await ensureDir(posix.dirname(remotePath))
      }
      let bytes = 0
      for (const rel of files) {
        const src = rel === '' ? local : join(local, rel)
        const remoteRel = rel.split(/[\\/]/).join('/')
        const dst = rel === '' ? remotePath : remotePath.replace(/\/$/, '') + '/' + remoteRel
        await ensureDir(posix.dirname(dst))
        await this.fastPut(sftp, src, dst, onProgress)
        bytes += statSync(src).size
      }
      return { bytes, files: files.length }
    }, { signal })
  }

  /** Download one remote file to a local path. */
  async download(alias: string, remotePath: string, localPath: string, onProgress?: (progress: TransferProgress) => void, signal?: AbortSignal): Promise<{ bytes: number }> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const stats = await this.sftpStat(sftp, remotePath)
      if (stats.isDirectory()) {
        throw new Error(`'${remotePath}' is a directory —directory download is not supported yet (download individual files)`)
      }
      const local = resolvePath(localPath)
      if (!existsSync(dirname(local))) mkdirSync(dirname(local), { recursive: true })
      await this.fastGet(sftp, remotePath, local, stats.size, onProgress)
      return { bytes: statSync(local).size }
    }, readAccess(signal))
  }

  /** List a remote directory (file browser). */
  async ls(alias: string, path: string, signal?: AbortSignal): Promise<RemoteDirEntry[]> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      return this.withSftpTimeout(
        sftp,
        (async () => {
          const list = await new Promise<Array<{ filename: string; attrs: Stats }>>((resolve, reject) => {
            sftp.readdir(path, (error, items) => error !== undefined ? reject(error) : resolve(items))
          })
          return this.classifyEntries(sftp, path, list)
        })(),
        this.sftpOpts.sftpOperationTimeoutMs,
        `remote ls timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${path}`,
      )
    }, readAccess(signal))
  }

  /** Resolve many remote paths to canonical form in one SFTP lease. */
  async realpaths(alias: string, remotePaths: readonly string[], signal?: AbortSignal): Promise<string[]> {
    if (remotePaths.length === 0) return []
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const results = new Array<string>(remotePaths.length)
      for (let start = 0; start < remotePaths.length; start += SYMLINK_STAT_BATCH) {
        const batch = remotePaths.slice(start, start + SYMLINK_STAT_BATCH)
        const resolved = await Promise.all(batch.map((path) => this.withSftpTimeout(
          sftp,
          new Promise<string>((resolve, reject) => {
            sftp.realpath(path, (error, canonical) => error !== undefined ? reject(error) : resolve(canonical))
          }),
          this.sftpOpts.sftpOperationTimeoutMs,
          `remote realpath timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${path}`,
        )))
        for (let i = 0; i < batch.length; i += 1) results[start + i] = resolved[i]!
      }
      return results
    }, readAccess(signal))
  }

  /**
   * Canonicalize one remote path over SFTP. With allowMissingLeaf the path is
   * canonicalized through its nearest existing ancestor and the suffix is
   * re-appended (realpath -m semantics).
   */
  async canonicalPath(
    alias: string,
    remotePath: string,
    options: { allowMissingLeaf?: boolean; signal?: AbortSignal } = {},
  ): Promise<string> {
    const { signal } = options
    const allowMissingLeaf = options.allowMissingLeaf === true
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const attempt = async (path: string): Promise<string | undefined> => {
        try {
          return await this.withSftpTimeout(
            sftp,
            new Promise<string>((resolve, reject) => {
              sftp.realpath(path, (error, canonical) => error !== undefined ? reject(error) : resolve(canonical))
            }),
            this.sftpOpts.sftpOperationTimeoutMs,
            `remote realpath timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${path}`,
          )
        } catch (error) {
          if (isMissingSftpError(error)) return undefined
          throw error
        }
      }
      const direct = await attempt(remotePath)
      if (direct !== undefined) return direct
      if (!allowMissingLeaf) throw new Error(`remote path does not exist: ${remotePath}`)

      let suffix: string[] = [posix.basename(remotePath)]
      let cursor = posix.dirname(remotePath)
      for (;;) {
        const canonical = await attempt(cursor)
        if (canonical !== undefined) return posix.join(canonical, ...suffix)
        const parent = posix.dirname(cursor)
        if (parent === cursor) throw new Error(`remote path has no existing ancestor: ${remotePath}`)
        suffix = [posix.basename(cursor), ...suffix]
        cursor = parent
      }
    }, readAccess(signal))
  }

  /**
   * Classify readdir entries, following symlinks in parallel batches so a
   * directory full of links costs a handful of round-trips.
   */
  async classifyEntries(
    sftp: SFTPWrapper,
    dirPath: string,
    list: Array<{ filename: string; attrs: Stats }>,
  ): Promise<RemoteDirEntry[]> {
    const resolved = new Array<'dir' | 'file' | 'other' | null>(list.length).fill(null)
    const linkIndexes = list
      .map((item, index) => (item.attrs.isSymbolicLink() ? index : -1))
      .filter((index) => index >= 0)
    const base = dirPath.replace(/\/+$/, '')
    for (let start = 0; start < linkIndexes.length; start += SYMLINK_STAT_BATCH) {
      const batch = linkIndexes.slice(start, start + SYMLINK_STAT_BATCH)
      await Promise.all(batch.map(async (index) => {
        try {
          const stats = await new Promise<Stats>((res, rej) => {
            sftp.stat(`${base}/${list[index]!.filename}`, (statError, stats) => statError !== undefined ? rej(statError) : res(stats))
          })
          resolved[index] = stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : 'other'
        } catch {
          resolved[index] = 'other' // dangling link
        }
      }))
    }
    return list.map((item, index): RemoteDirEntry => {
      let type: 'dir' | 'file' | 'other' = item.attrs.isDirectory() ? 'dir' : item.attrs.isFile() ? 'file' : 'other'
      if (type === 'other' && item.attrs.isSymbolicLink()) type = resolved[index] ?? 'other'
      return { name: item.filename, type, size: item.attrs.size, mtimeMs: item.attrs.mtime * 1000, mode: item.attrs.mode }
    })
  }

  /** Stat one remote path (file browser / conflict checks). */
  async stat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'dir' | 'file' | 'other'; size: number; mtimeMs: number; mode: number }> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const attrs = await this.withTimeout(this.sftpStat(sftp, remotePath), this.sftpOpts.sftpOperationTimeoutMs, `remote stat timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${remotePath}`)
      return {
        type: attrs.isDirectory() ? 'dir' : attrs.isFile() ? 'file' : 'other',
        size: attrs.size,
        mtimeMs: attrs.mtime * 1000,
        mode: attrs.mode,
      }
    }, readAccess(signal))
  }

  /** Lstat one remote path without following the final symlink. */
  async lstat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'file' | 'directory' | 'symlink' | 'other'; size: number; mtimeMs: number; mode: number } | undefined> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      try {
        const attrs = await this.sftpLstat(sftp, remotePath)
        return {
          type: attrs.isSymbolicLink() ? 'symlink' : attrs.isDirectory() ? 'directory' : attrs.isFile() ? 'file' : 'other',
          size: attrs.size,
          mtimeMs: attrs.mtime * 1000,
          mode: attrs.mode,
        }
      } catch (error) {
        if (isMissingSftpError(error)) return undefined
        throw error
      }
    }, readAccess(signal))
  }

  /** Open a remote file read stream; the pooled lease lives until stream end/close/error/destroy. */
  async readStream(
    alias: string,
    remotePath: string,
    signal?: AbortSignal,
    range?: { offset: number; length: number },
  ): Promise<Readable> {
    if (range !== undefined) {
      if (!Number.isSafeInteger(range.offset) || range.offset < 0) throw new Error('read stream offset must be a non-negative safe integer')
      if (!Number.isSafeInteger(range.length) || range.length <= 0) throw new Error('read stream length must be a positive safe integer')
      if (!Number.isSafeInteger(range.offset + range.length)) throw new Error('read stream range must stay within safe integer bounds')
    }
    let lease: ClientLease | undefined
    let lastError: unknown
    // Acquisition is safe to retry because no SFTP operation has started.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        lease = await this.access.acquire(alias, { kind: 'stream', signal })
        break
      } catch (error) {
        lastError = error
        if (signal?.aborted === true || attempt === 3) {
          throw error instanceof Error ? error : new Error(String(error))
        }
      }
    }
    if (lease === undefined) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError))
    }

    let sftpEntry: SftpCacheEntry | undefined
    let sftpEntryLeft = false
    const leaveSftpEntry = (): void => {
      if (sftpEntryLeft) return
      sftpEntryLeft = true
      this.leave(sftpEntry)
    }
    try {
      const sftp = await this.sftpFor(lease.client)
      sftpEntry = this.enter(sftp)
      const options = range === undefined
        ? undefined
        : { start: range.offset, end: range.offset + range.length - 1 }
      const stream = sftp.createReadStream(remotePath, options) as unknown as Readable

      let released = false
      let idleTimer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        const error = signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('remote read stream aborted'), { name: 'AbortError' })
        stream.destroy(error)
      }
      const armIdleTimeout = (): void => {
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          stream.destroy(new Error(`remote read stream made no progress for ${this.sftpOpts.sftpReadTimeoutMs}ms: ${remotePath}`))
        }, this.sftpOpts.sftpReadTimeoutMs)
        idleTimer.unref?.()
      }
      const release = (): void => {
        if (released) return
        released = true
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        signal?.removeEventListener('abort', onAbort)
        stream.removeListener('data', armIdleTimeout)
        stream.removeListener('end', release)
        stream.removeListener('close', release)
        stream.removeListener('error', release)
        leaveSftpEntry()
        lease.release()
      }
      stream.on('data', armIdleTimeout)
      stream.once('end', release)
      stream.once('close', release)
      stream.once('error', release)

      const originalDestroy = stream.destroy
      stream.destroy = function destroy(error?: Error): typeof stream {
        try {
          return originalDestroy.call(this, error) as typeof stream
        } finally {
          release()
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted === true) onAbort()
      else armIdleTimeout()
      return stream
    } catch (error) {
      leaveSftpEntry()
      lease.release()
      throw error
    }
  }

  /** Read one remote file fully into memory (text or binary) with its mtime. */
  async readFile(alias: string, remotePath: string, maxBytes?: number, signal?: AbortSignal): Promise<{ content: Buffer; mtime: number; size: number }> {
    const requestedLimit = maxBytes ?? this.sftpOpts.maxReadFileBytes
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit <= 0) throw new Error('readFile maxBytes must be a positive safe integer')
    const limit = Math.min(requestedLimit, this.sftpOpts.maxReadFileBytes)
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const entry = this.enter(sftp)
      try {
        const attrs = await this.sftpStat(sftp, remotePath)
        if (attrs.isDirectory()) throw new Error(`'${remotePath}' is a directory`)
        if (attrs.size > limit) throw new Error(`remote file exceeds the ${limit}-byte read limit: ${remotePath}`)
        const chunks: Buffer[] = []
        let total = 0
        let readStream: Readable | undefined
        await new Promise<void>((resolve, reject) => {
          readStream = sftp.createReadStream(remotePath) as unknown as Readable
          let settled = false
          let idleTimer: NodeJS.Timeout | undefined
          let abortListener: (() => void) | undefined
          const clearIdle = (): void => {
            if (idleTimer !== undefined) clearTimeout(idleTimer)
          }
          const cleanup = (): void => {
            clearIdle()
            if (abortListener !== undefined) signal?.removeEventListener('abort', abortListener)
          }
          const fail = (error: Error): void => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          }
          const onAbort = (): void => {
            if (settled) return
            const error = signal?.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error('remote read aborted'), { name: 'AbortError' })
            fail(error)
            try { readStream?.destroy(error) } catch { /* already closed */ }
          }
          abortListener = onAbort
          const armIdle = (): void => {
            clearIdle()
            idleTimer = setTimeout(() => {
              if (settled) return
              fail(new Error(`remote read made no progress for ${this.sftpOpts.sftpReadTimeoutMs}ms: ${remotePath}`))
              try { readStream?.destroy() } catch { /* already closed */ }
            }, this.sftpOpts.sftpReadTimeoutMs)
            idleTimer.unref?.()
          }
          readStream.on('data', (chunk: Buffer) => {
            if (settled) return
            armIdle()
            total += chunk.length
            if (total > limit) {
              fail(new Error(`remote file exceeded the ${limit}-byte read limit while streaming: ${remotePath}`))
              try { readStream?.destroy() } catch { /* already closed */ }
              return
            }
            chunks.push(chunk)
          })
          readStream.on('error', (error: Error) => { fail(error) })
          readStream.on('end', () => {
            if (settled) return
            settled = true
            cleanup()
            resolve()
          })
          signal?.addEventListener('abort', onAbort, { once: true })
          if (signal?.aborted === true) onAbort()
          else armIdle()
        })
        return { content: Buffer.concat(chunks, total), mtime: attrs.mtime * 1000, size: attrs.size }
      } finally {
        this.leave(entry)
      }
    }, readAccess(signal))
  }

  /** Write one remote file from memory (parents are created). */
  async writeFile(alias: string, remotePath: string, content: Buffer, expectedMtime?: number, signal?: AbortSignal): Promise<{ mtime: number }> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const entry = this.enter(sftp)
      try {
        await this.ensureRemoteDir(sftp, posix.dirname(remotePath))
        if (expectedMtime !== undefined) {
          const attrs = await this.withTimeout(this.sftpStat(sftp, remotePath), this.sftpOpts.sftpOperationTimeoutMs, `remote write preflight stat timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${remotePath}`)
          const current = attrs.mtime * 1000
          if (current !== expectedMtime) {
            throw new Error(`mtime conflict: remote mtime ${current} != expected ${expectedMtime}`)
          }
        }
        let writeStream: Writable | undefined
        await new Promise<void>((resolve, reject) => {
          writeStream = sftp.createWriteStream(remotePath)
          let settled = false
          let idleTimer: NodeJS.Timeout | undefined
          const clearIdle = (): void => {
            if (idleTimer !== undefined) clearTimeout(idleTimer)
          }
          const fail = (error: Error): void => {
            if (settled) return
            settled = true
            clearIdle()
            reject(error)
          }
          const armIdle = (): void => {
            clearIdle()
            idleTimer = setTimeout(() => {
              if (settled) return
              const error = new Error(`remote write made no progress for ${this.sftpOpts.sftpReadTimeoutMs}ms: ${remotePath}`)
              fail(error)
              try { writeStream?.destroy(error) } catch { /* already closed */ }
              this.retireSharedSubsystem(sftp)
            }, this.sftpOpts.sftpReadTimeoutMs)
            idleTimer.unref?.()
          }
          writeStream.on('error', (error: Error) => { fail(error) })
          writeStream.on('close', () => {
            if (settled) return
            settled = true
            clearIdle()
            resolve()
          })
          const writeNext = (offset: number): void => {
            if (settled || writeStream === undefined) return
            if (offset >= content.length) {
              try { writeStream.end() } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
              return
            }
            const nextOffset = Math.min(offset + 64 * 1024, content.length)
            try {
              writeStream.write(content.subarray(offset, nextOffset), (error?: Error | null) => {
                if (settled) return
                if (error != null) {
                  fail(error)
                  return
                }
                armIdle()
                queueMicrotask(() => { writeNext(nextOffset) })
              })
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)))
            }
          }
          armIdle()
          writeNext(0)
        })
        const attrs = await this.withTimeout(this.sftpStat(sftp, remotePath), this.sftpOpts.sftpOperationTimeoutMs, `remote write result stat timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${remotePath}`)
        return { mtime: attrs.mtime * 1000 }
      } finally {
        this.leave(entry)
      }
    }, { signal })
  }

  /** Create a remote directory chain (mkdir -p semantics). */
  async mkdir(alias: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      await this.ensureRemoteDir(sftp, remotePath)
    }, { signal })
  }

  /**
   * Remove a remote file or directory. Directories require recursive: true
   * and are walked depth-first. Deletion never follows symlinks.
   */
  async rm(alias: string, remotePath: string, recursive = false, signal?: AbortSignal): Promise<void> {
    const candidatePath = remotePath.replace(/\/+$/, '')
    if (remotePath === '' || candidatePath === '' || candidatePath === '/') {
      throw new Error(`refusing to delete root path '${remotePath}'`)
    }
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      const entry = this.enter(sftp)
      try {
        const deadlineAt = Date.now() + this.sftpOpts.sftpRecursiveRmTimeoutMs
        const remaining = (): number => {
          const value = deadlineAt - Date.now()
          if (value <= 0) {
            this.retireSharedSubsystem(sftp)
            throw new Error(`remote recursive rm timed out after ${this.sftpOpts.sftpRecursiveRmTimeoutMs}ms: ${remotePath}`)
          }
          return Math.min(value, this.sftpOpts.sftpOperationTimeoutMs)
        }

        // Inspect the leaf before canonicalizing: realpath follows a leaf
        // symlink, which could turn /link-to-dir into its target.
        const leafAttrs = await this.sftpLstat(sftp, candidatePath, recursive ? remaining() : this.sftpOpts.sftpOperationTimeoutMs)
        if (leafAttrs.isSymbolicLink()) {
          await this.sftpUnlink(sftp, candidatePath, recursive ? remaining() : this.sftpOpts.sftpOperationTimeoutMs)
          return
        }

        const realpathBudget = recursive ? remaining() : this.sftpOpts.sftpOperationTimeoutMs
        const canonical = await this.withSftpTimeout(sftp, new Promise<string>((resolve, reject) => {
          sftp.realpath(candidatePath, (error, resolved) => error !== undefined ? reject(error) : resolve(resolved))
        }), realpathBudget, `remote realpath timed out after ${realpathBudget}ms: ${candidatePath}`)
        const canonicalPath = canonical.replace(/\/+$/, '') || '/'
        if (canonicalPath === '/') {
          throw new Error(`refusing to delete root-equivalent path '${remotePath}'`)
        }

        if (!leafAttrs.isDirectory()) {
          await this.sftpUnlink(sftp, canonicalPath, recursive ? remaining() : this.sftpOpts.sftpOperationTimeoutMs)
          return
        }
        if (!recursive) throw new Error(`'${remotePath}' is a directory —pass recursive: true`)
        const remove = async (dir: string): Promise<void> => {
          const readBudget = remaining()
          const list = await this.withSftpTimeout(sftp, new Promise<Array<{ filename: string }>>((resolve, reject) => {
            sftp.readdir(dir, (error, entries) => error !== undefined ? reject(error) : resolve(entries))
          }), readBudget, `remote readdir timed out after ${readBudget}ms: ${dir}`)
          for (const childEntry of list) {
            const child = dir.replace(/\/+$/, '') + '/' + childEntry.filename
            const childAttrs = await this.sftpLstat(sftp, child, remaining())
            if (childAttrs.isSymbolicLink() || !childAttrs.isDirectory()) {
              await this.sftpUnlink(sftp, child, remaining())
            } else {
              await remove(child)
            }
          }
          const removeBudget = remaining()
          await this.withSftpTimeout(sftp, new Promise<void>((resolve, reject) => {
            sftp.rmdir(dir, (error) => error !== undefined ? reject(error) : resolve())
          }), removeBudget, `remote rmdir timed out after ${removeBudget}ms: ${dir}`)
        }
        await remove(canonicalPath)
      } finally {
        this.leave(entry)
      }
    }, { signal })
  }

  /** Rename / move a remote path, preferring OpenSSH's atomic posix-rename. */
  async rename(alias: string, fromPath: string, toPath: string, signal?: AbortSignal): Promise<void> {
    return this.access.withClient(alias, async (client) => {
      const sftp = await this.sftpFor(client)
      await this.withSftpTimeout(sftp, new Promise<void>((resolve, reject) => {
        const finish: (error?: Error | null) => void = (error) => (error !== undefined && error !== null ? reject(error) : resolve())
        try {
          sftp.ext_openssh_rename(fromPath, toPath, (extensionError) => {
            if (extensionError === undefined || extensionError === null) {
              resolve()
              return
            }
            sftp.rename(fromPath, toPath, finish)
          })
        } catch {
          sftp.rename(fromPath, toPath, finish)
        }
      }), this.sftpOpts.sftpOperationTimeoutMs, `remote rename timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${fromPath} -> ${toPath}`)
    }, { signal })
  }
}
