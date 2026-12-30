/**
 * Short-TTL metadata cache for SFTP stat/lstat/realpath/list results (M2.5).
 *
 * Any write-side operation invalidates the target, its parent and descendants
 * so callers never observe metadata that predates their own mutation. The
 * cache is capped (LRU by insertion/use order) and never caches file contents.
 *
 * @module dsh-hardssh/ssh/sftp/cache
 */
import { posix } from 'node:path'

export interface SftpMetadataCacheOptions {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
}

interface CacheEntry {
  value: unknown
  expiresAt: number
}

function keyOf(alias: string, kind: string, path: string): string {
  return `${alias}\0${kind}\0${posix.normalize(path)}`
}

export class SftpMetadataCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: SftpMetadataCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 1_500
    this.maxEntries = options.maxEntries ?? 2_000
    this.now = options.now ?? (() => Date.now())
  }

  get<T>(alias: string, kind: string, path: string): T | undefined {
    const key = keyOf(alias, kind, path)
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    // Refresh LRU order.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value as T
  }

  set<T>(alias: string, kind: string, path: string, value: T): void {
    const key = keyOf(alias, kind, path)
    if (this.entries.has(key)) this.entries.delete(key)
    else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs })
  }

  /** Invalidate one path, its parent directory and any cached descendants. */
  invalidatePath(alias: string, path: string): void {
    const normalized = posix.normalize(path)
    const parent = posix.dirname(normalized)
    const prefix = `${alias}\0`
    const childPrefix = normalized === '/' ? '/' : `${normalized}/`
    for (const key of [...this.entries.keys()]) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const kindEnd = rest.indexOf('\0')
      if (kindEnd < 0) continue
      const entryPath = rest.slice(kindEnd + 1)
      if (entryPath === normalized || entryPath === parent || entryPath.startsWith(childPrefix)) {
        this.entries.delete(key)
      }
    }
  }

  /** Invalidate every cached entry for one alias (disconnect/invalidation). */
  invalidateAlias(alias: string): void {
    const prefix = `${alias}\0`
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
  }

  /** Clear the entire cache (engine dispose). */
  clear(): void {
    this.entries.clear()
  }

  /** Number of currently retained entries (diagnostics/tests). */
  get size(): number {
    return this.entries.size
  }
}
