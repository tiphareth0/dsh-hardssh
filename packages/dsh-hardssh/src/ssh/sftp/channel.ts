/** Long-lived per-client SFTP subsystem channel cache, leases, timeouts, and transfer primitives. */

import { statSync, unlinkSync } from 'node:fs'
import { Client, type SFTPWrapper, type Stats } from 'ssh2'
import type { ClientLease } from '../connection/lease.ts'
import { createTransferProgressTracker } from '../transfer/progress.ts'
import type { TransferProgress } from '../protocol.ts'

/** Lets an SFTP operation declare the point after which replay is unsafe. */
export interface SftpOperationControl {
  markCommitted(): void
}

/** Options for one access.withClient() call. */
export interface SftpClientOptions {
  /** Total acquire+operation attempt budget (default 3). */
  attempts?: number
  retryPolicy?: 'never' | 'connect-only' | 'idempotent'
  signal?: AbortSignal
}

/** Narrow connection dependency of the SFTP component. */
export interface SftpClientAccess {
  withClient<T>(
    alias: string,
    fn: (client: Client, control: SftpOperationControl) => Promise<T>,
    options?: SftpClientOptions,
  ): Promise<T>
  acquire(alias: string, options: { kind: 'operation' | 'stream'; signal?: AbortSignal }): Promise<ClientLease>
}

/** Engine knobs read by the SFTP component. */
export interface SftpOptions {
  sftpConcurrency: number
  sftpOpenTimeoutMs: number
  sftpOperationTimeoutMs: number
  sftpReadTimeoutMs: number
  maxReadFileBytes: number
  sftpTransferIdleTimeoutMs: number
  sftpRecursiveRmTimeoutMs: number
}

/** One cached SFTP subsystem channel for a live pooled client. */
export interface SftpCacheEntry {
  promise: Promise<SFTPWrapper>
  wrapper?: SFTPWrapper
  /** Owner client, so a timed-out request can find and rotate its channel. */
  client: Client
  /** Requests currently riding this channel. */
  inFlight: number
  /** A request timed out while others were in flight: rotate once idle. */
  suspect: boolean
  cancel(error: Error): void
}

export function isMissingSftpError(error: unknown): boolean {
  const code = String((error as { code?: unknown } | undefined)?.code ?? '')
  return /NO_SUCH_FILE|ENOENT|no such file|does not exist/i.test(`${code} ${String(error)}`)
}

/**
 * Owns the cached SFTP subsystem per live pooled client, lease counting for
 * shared-channel timeouts, and low-level stat/transfer primitives.
 */
export class SftpChannelPool {
  /**
   * One cached subsystem channel per live client. `Client.sftp()` opens a NEW
   * subsystem per call, which can exhaust OpenSSH's MaxSessions.
   */
  private readonly channelCache = new Map<Client, SftpCacheEntry>()

  constructor(protected readonly sftpOpts: SftpOptions) {}

  /** Backwards-compatible diagnostics view of the cached subsystem channels. */
  protected get cache(): Map<Client, SftpCacheEntry> {
    return this.channelCache
  }

  /** Reject a promise after `ms` (unref'd so it never keeps the process alive). */
  withTimeout<T>(promise: Promise<T>, ms: number, message: string, onTimeout?: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { onTimeout?.() } catch { /* best-effort abort */ }
        reject(new Error(message))
      }, ms)
      timer.unref?.()
      promise.then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  /**
   * Bound one SFTP request and retire the subsystem only when it is safe.
   * A timeout marks the shared channel suspect and rotates it once idle.
   */
  withSftpTimeout<T>(
    sftp: SFTPWrapper,
    promise: Promise<T>,
    ms: number,
    message: string,
    onTimeout?: () => void,
  ): Promise<T> {
    const entry = this.enter(sftp)
    return this.withTimeout(promise, ms, message, () => {
      try { onTimeout?.() } catch { /* best-effort operation abort */ }
      this.retireSharedSubsystem(sftp)
    }).finally(() => { this.leave(entry) })
  }

  /** Count one operation against a cached subsystem's in-flight set. */
  protected enter(sftp: SFTPWrapper): SftpCacheEntry | undefined {
    const entry = this.entryFor(sftp)
    if (entry !== undefined) entry.inFlight += 1
    return entry
  }

  /** End one operation's count; rotate a suspect channel only once it drains. */
  protected leave(entry: SftpCacheEntry | undefined): void {
    if (entry === undefined) return
    entry.inFlight = Math.max(0, entry.inFlight - 1)
    if (entry.inFlight === 0 && entry.suspect) this.rotateSuspect(entry)
  }

  /** Mark a subsystem suspect after a timeout; rotate once the last request drains. */
  protected retireSharedSubsystem(sftp: SFTPWrapper): void {
    const entry = this.entryFor(sftp)
    if (entry === undefined) {
      try { sftp.end() } catch { /* channel already closed */ }
      return
    }
    entry.suspect = true
    if (entry.inFlight === 0) this.rotateSuspect(entry)
  }

  /** The cache entry owning one resolved subsystem channel, if still cached. */
  private entryFor(sftp: SFTPWrapper): SftpCacheEntry | undefined {
    for (const entry of this.channelCache.values()) {
      if (entry.wrapper === sftp) return entry
    }
    return undefined
  }

  /** Drop a suspect channel once it has drained, so the next call reopens. */
  private rotateSuspect(entry: SftpCacheEntry): void {
    if (this.channelCache.get(entry.client) === entry) this.channelCache.delete(entry.client)
    try { entry.wrapper?.end() } catch { /* already closed */ }
  }

  /** Stat wrapper (one SFTP stat call). */
  sftpStat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
    return this.withSftpTimeout(sftp, new Promise((resolve, reject) => {
      sftp.stat(remotePath, (error, stats) => error !== undefined ? reject(error) : resolve(stats))
    }), this.sftpOpts.sftpOperationTimeoutMs, `remote stat timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${remotePath}`)
  }

  /** Lstat wrapper (does NOT follow symlinks — the deletion safety gate). */
  sftpLstat(sftp: SFTPWrapper, remotePath: string, timeoutMs = this.sftpOpts.sftpOperationTimeoutMs): Promise<Stats> {
    return this.withSftpTimeout(sftp, new Promise((resolve, reject) => {
      sftp.lstat(remotePath, (error, stats) => error !== undefined ? reject(error) : resolve(stats))
    }), timeoutMs, `remote lstat timed out after ${timeoutMs}ms: ${remotePath}`)
  }

  /** Unlink wrapper with the same per-operation deadline as every other SFTP callback. */
  sftpUnlink(sftp: SFTPWrapper, remotePath: string, timeoutMs = this.sftpOpts.sftpOperationTimeoutMs): Promise<void> {
    return this.withSftpTimeout(sftp, new Promise<void>((resolve, reject) => {
      sftp.unlink(remotePath, (error) => error !== undefined ? reject(error) : resolve())
    }), timeoutMs, `remote unlink timed out after ${timeoutMs}ms: ${remotePath}`)
  }

  /**
   * The (cached) SFTP channel for a pooled client. When the channel closes the
   * cache entry is dropped so the next call opens SFTP on the replacement
   * connection. Failed opens are evicted so a transient failure can retry.
   */
  sftpFor(client: Client): Promise<SFTPWrapper> {
    const cached = this.channelCache.get(client)
    if (cached !== undefined) return cached.promise

    let resolveOpen!: (sftp: SFTPWrapper) => void
    let rejectOpen!: (error: Error) => void
    let openSettled = false
    let disposed = false
    let timer: NodeJS.Timeout | undefined
    const promise = new Promise<SFTPWrapper>((resolve, reject) => {
      resolveOpen = resolve
      rejectOpen = reject
    })
    const entry: SftpCacheEntry = {
      promise,
      client,
      inFlight: 0,
      suspect: false,
      cancel: (error) => {
        if (disposed) return
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        if (this.channelCache.get(client) === entry) this.channelCache.delete(client)
        if (entry.wrapper !== undefined) {
          try { entry.wrapper.end() } catch { /* already closed */ }
        } else {
          try { client.destroy() } catch { /* already closed */ }
        }
        if (!openSettled) {
          openSettled = true
          rejectOpen(error)
        }
      },
    }
    this.channelCache.set(client, entry)
    timer = setTimeout(() => {
      entry.cancel(new Error(`SFTP subsystem open timed out after ${this.sftpOpts.sftpOpenTimeoutMs}ms`))
    }, this.sftpOpts.sftpOpenTimeoutMs)
    timer.unref?.()

    try {
      client.sftp((error, sftp) => {
        if (disposed || this.channelCache.get(client) !== entry) {
          if (sftp !== undefined) {
            try { sftp.end() } catch { /* stale late callback */ }
          }
          return
        }
        if (error !== undefined) {
          entry.cancel(error instanceof Error ? error : new Error(String(error)))
          return
        }
        openSettled = true
        if (timer !== undefined) clearTimeout(timer)
        entry.wrapper = sftp
        const evict = (): void => {
          if (this.channelCache.get(client) === entry) this.channelCache.delete(client)
        }
        sftp.once('close', evict)
        sftp.once('error', evict)
        resolveOpen(sftp)
      })
    } catch (error) {
      entry.cancel(error instanceof Error ? error : new Error(String(error)))
    }
    return promise
  }

  /** Create a remote directory chain (stat-then-mkdir per segment). */
  async ensureRemoteDir(sftp: SFTPWrapper, remote: string): Promise<void> {
    const segments = remote.replace(/^\/+/, '').split('/').filter(segment => segment !== '')
    for (let index = 0; index < segments.length; index += 1) {
      const current = '/' + segments.slice(0, index + 1).join('/')
      try {
        await this.sftpStat(sftp, current)
        continue
      } catch (error) {
        // Only absence authorizes mkdir.
        if (!isMissingSftpError(error)) throw error
      }
      try {
        await this.withSftpTimeout(sftp, new Promise<void>((resolve, reject) => {
          sftp.mkdir(current, (error) => error !== undefined ? reject(error) : resolve())
        }), this.sftpOpts.sftpOperationTimeoutMs, `remote mkdir timed out after ${this.sftpOpts.sftpOperationTimeoutMs}ms: ${current}`)
      } catch (error) {
        const code = String((error as { code?: unknown } | undefined)?.code ?? '')
        if (!/EEXIST|already exists/i.test(`${code} ${String(error)}`)) throw error
      }
    }
  }

  fastPut(sftp: SFTPWrapper, src: string, dst: string, onProgress?: (progress: TransferProgress) => void): Promise<void> {
    const entry = this.enter(sftp)
    return new Promise<void>((resolve, reject) => {
      const tracker = createTransferProgressTracker(dst, statSync(src).size, onProgress)
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const arm = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          const error = new Error(`remote upload made no progress for ${this.sftpOpts.sftpTransferIdleTimeoutMs}ms: ${dst}`)
          tracker.fail(error)
          this.retireSharedSubsystem(sftp)
          reject(error)
        }, this.sftpOpts.sftpTransferIdleTimeoutMs)
        timer.unref?.()
      }
      arm()
      try {
        sftp.fastPut(src, dst, {
          concurrency: this.sftpOpts.sftpConcurrency,
          step: (transferred: number, _chunk: number, total: number) => {
            if (settled) return
            arm()
            tracker.step(transferred, total)
          },
        }, (error) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (error !== undefined) {
            tracker.fail(error)
            reject(error)
          } else {
            tracker.done()
            resolve()
          }
        })
      } catch (error) {
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        const failure = error instanceof Error ? error : new Error(String(error))
        tracker.fail(failure)
        reject(failure)
      }
    }).finally(() => { this.leave(entry) })
  }

  fastGet(sftp: SFTPWrapper, src: string, dst: string, initialTotal: number, onProgress?: (progress: TransferProgress) => void): Promise<void> {
    const entry = this.enter(sftp)
    return new Promise<void>((resolve, reject) => {
      const tracker = createTransferProgressTracker(src, initialTotal, onProgress)
      const removePartial = (): void => { try { unlinkSync(dst) } catch { /* absent or already removed */ } }
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const arm = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => {
          if (settled) return
          settled = true
          const error = new Error(`remote download made no progress for ${this.sftpOpts.sftpTransferIdleTimeoutMs}ms: ${src}`)
          tracker.fail(error)
          removePartial()
          this.retireSharedSubsystem(sftp)
          reject(error)
        }, this.sftpOpts.sftpTransferIdleTimeoutMs)
        timer.unref?.()
      }
      arm()
      try {
        sftp.fastGet(src, dst, {
          concurrency: this.sftpOpts.sftpConcurrency,
          step: (transferred: number, _chunk: number, total: number) => {
            if (settled) return
            arm()
            tracker.step(transferred, total)
          },
        }, (error) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (error !== undefined) {
            tracker.fail(error)
            removePartial()
            reject(error)
          } else {
            tracker.done()
            resolve()
          }
        })
      } catch (error) {
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        const failure = error instanceof Error ? error : new Error(String(error))
        tracker.fail(failure)
        removePartial()
        reject(failure)
      }
    }).finally(() => { this.leave(entry) })
  }

  /** Drop one client's cached channel when the pooled client is disposed. */
  onClientDisposed(client: Client, error: Error): void {
    this.channelCache.get(client)?.cancel(error)
  }

  /** Drop every cached channel (engine dispose). */
  dispose(error: Error): void {
    for (const entry of [...this.channelCache.values()]) entry.cancel(error)
  }
}
