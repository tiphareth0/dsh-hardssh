/**
 * Single internal seam router + per-workspace SSH world cache.
 *
 * Replaces the former 7-file WorkspaceCore / Registry / ConnectionManager /
 * Namespace / Provider indirection with one direct cache over `WorkspaceLedger`:
 * `SshFileSystem`, `SshSubprocessRuntime`, and `RemoteSearchService` are all
 * synchronous to construct and are shared across `ctx.fs`, `ctx.subprocess`,
 * `remote_*` tools, and `ctx.workspaceRuntime`.
 *
 * Host-internal only (provided as `hardsshSeam`, never exposed through the
 * public `ctx.workspaceRuntime` SDK surface).
 *
 * @module dsh-hardssh/runtime/world-pool
 */

import type { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SshEngine } from '../ssh/engine.ts'
import type { WorkspaceState } from '../protocol.ts'
import { SshFileSystem } from '../remote/remote-fs.ts'
import { SshSubprocessRuntime } from '../remote/remote-subprocess.ts'
import { RemoteSearchService } from '../remote-search.ts'
import type { WorkspaceWorld } from '../switch/switch-fs.ts'
import { isPathUnderAnchor, normalizeAnchorPath, translateAnchorPath } from '../shared/path-utils.ts'
import { safeRealpathSync, type WorkspaceLedger } from './workspace-ledger.ts'
import type { WorkspaceRecord } from './workspace-model.ts'

const NAMESPACE_PREFIX = 'wfs://'
const LEGACY_SSH_NAMESPACE_PREFIX = 'ssh:'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-internal seam router shared by `hardssh-fs` and `hardssh-subprocess`. */
    hardsshSeam: WorkspaceWorldPool
  }
}

export interface CachedSshWorld {
  readonly workspaceId: string
  readonly alias: string
  readonly remoteRoot: string
  readonly anchorPath: string
  readonly fs: SshFileSystem
  readonly subprocess: SshSubprocessRuntime
  readonly search: RemoteSearchService
}

function isValidWorkspaceId(id: string): boolean {
  return id !== '' && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\0')
}

/** Encode a workspace id as a case-preserving `wfs://<id>/` target namespace. */
export function encodeWorkspaceNamespace(workspaceId: string): string {
  return `${NAMESPACE_PREFIX}${encodeURIComponent(workspaceId)}/`
}

/** Decode a `wfs://<id>/...` or legacy `ssh:<recordId>:...` namespace back to its workspace id. */
export function decodeWorkspaceNamespace(namespace: string): string | undefined {
  if (namespace.startsWith(NAMESPACE_PREFIX)) {
    const rest = namespace.slice(NAMESPACE_PREFIX.length)
    const slash = rest.indexOf('/')
    const encodedId = slash >= 0 ? rest.slice(0, slash) : rest
    if (encodedId === '') return undefined
    try {
      const id = decodeURIComponent(encodedId)
      return isValidWorkspaceId(id) ? id : undefined
    } catch {
      return undefined
    }
  }
  if (namespace.startsWith(LEGACY_SSH_NAMESPACE_PREFIX)) {
    const rest = namespace.slice(LEGACY_SSH_NAMESPACE_PREFIX.length)
    const colon = rest.indexOf(':')
    if (colon <= 0) return undefined
    const id = rest.slice(0, colon)
    return isValidWorkspaceId(id) ? id : undefined
  }
  return undefined
}

export class WorkspaceWorldPool {
  readonly #ctx: Context
  readonly #engine: SshEngine
  readonly #worlds = new Map<string, CachedSshWorld>()
  readonly #unsubLedger: () => void
  #ready = false
  #readyPromise: Promise<void>
  #resolveReady!: () => void
  #rejectReady!: (error: unknown) => void
  #settled = false

  constructor(
    ctx: Context,
    readonly ledger: WorkspaceLedger,
    engine: SshEngine,
  ) {
    this.#ctx = ctx
    this.#engine = engine
    this.#readyPromise = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve
      this.#rejectReady = reject
    })
    // Prevent unhandled rejection when initialization fails before any waiter attaches.
    this.#readyPromise.catch(() => {})

    this.#unsubLedger = ledger.subscribe((change) => {
      if (change.type === 'replaced') {
        void this.evictAll()
      } else if (change.type === 'removed' || change.type === 'updated' || change.type === 'renamed') {
        void this.evict(change.record.id)
      }
    })
  }

  isReady(): boolean {
    return this.#ready
  }

  whenReady(): Promise<void> {
    return this.#readyPromise
  }

  async initialize(): Promise<void> {
    try {
      await this.ledger.list()
      this.#ready = true
      if (!this.#settled) {
        this.#settled = true
        this.#resolveReady()
      }
    } catch (error) {
      this.#ready = false
      if (!this.#settled) {
        this.#settled = true
        this.#rejectReady(error)
      }
      throw error
    }
  }

  /** Longest-anchor-prefix lookup over the detached synchronous ledger snapshot. */
  recordByAnchorSync(path: string | undefined): WorkspaceRecord | undefined {
    if (path === undefined || path === '') return undefined
    const snapshot = this.ledger.snapshotSync().records
    const matchFor = (candidate: string): WorkspaceRecord | undefined => {
      let best: WorkspaceRecord | undefined
      let bestLen = -1
      for (const record of snapshot) {
        const anchor = record.anchor?.path
        if (anchor === undefined) continue
        if (!isPathUnderAnchor(anchor, candidate)) continue
        const len = normalizeAnchorPath(anchor).length
        if (len > bestLen) {
          best = record
          bestLen = len
        }
      }
      return best
    }
    const direct = matchFor(path)
    if (direct !== undefined) return direct
    const canonical = safeRealpathSync(path)
    return canonical !== undefined && canonical !== path ? matchFor(canonical) : undefined
  }

  recordByIdSync(id: string): WorkspaceRecord | undefined {
    return this.ledger.snapshotSync().records.find(record => record.id === id)
  }

  /** Lazily construct and cache the SSH fs/subprocess/search bundle for one record. */
  sshWorldForRecord(record: WorkspaceRecord): CachedSshWorld | undefined {
    if (record.provider.id !== 'ssh') return undefined
    const alias = record.provider.connectionRef?.alias ?? record.provider.connectionRef?.id ?? ''
    if (alias === '' || record.location.root === '') return undefined
    const existing = this.#worlds.get(record.id)
    if (existing !== undefined
      && existing.alias === alias
      && existing.remoteRoot === record.location.root
      && existing.anchorPath === (record.anchor?.path ?? '')) {
      return existing
    }
    if (existing !== undefined) void this.evict(record.id)

    const remoteRoot = record.location.root
    const stateOf = (): WorkspaceState => ({ mode: 'remote', alias, remoteRoot })
    const fs = new SshFileSystem(this.#ctx.isolate('fs'), this.#engine, stateOf, remoteRoot)
    const subprocess = new SshSubprocessRuntime(this.#ctx.isolate('subprocess'), this.#engine, stateOf)
    const search = new RemoteSearchService(this.#engine, (a, signal) => this.#engine.capabilities(a, signal))
    const world: CachedSshWorld = {
      workspaceId: record.id,
      alias,
      remoteRoot,
      anchorPath: record.anchor?.path ?? '',
      fs,
      subprocess,
      search,
    }
    this.#worlds.set(record.id, world)
    return world
  }

  private toFsWorld(record: WorkspaceRecord): WorkspaceWorld | undefined {
    if (record.anchor === undefined) return undefined
    const ssh = this.sshWorldForRecord(record)
    if (ssh === undefined) return undefined
    return {
      backend: ssh.fs as FileSystem,
      namespace: encodeWorkspaceNamespace(record.id),
      anchorPath: record.anchor.path,
      remoteRoot: record.location.root,
    }
  }

  fsWorldFor(cwd: string | undefined, reservedAnchorRoots: readonly string[]): WorkspaceWorld | undefined {
    if (!this.#ready) {
      if (cwd !== undefined && reservedAnchorRoots.some(root => isPathUnderAnchor(root, cwd))) {
        throw new Error('fs-ssh: workspace routing is unavailable while the workspace runtime is not ready (anchor path fails closed)')
      }
      return undefined
    }
    const record = this.recordByAnchorSync(cwd)
    return record === undefined ? undefined : this.toFsWorld(record)
  }

  fsWorldForNamespace(namespace: string): WorkspaceWorld | undefined {
    if (!this.#ready) return undefined
    const id = decodeWorkspaceNamespace(namespace)
    if (id === undefined) return undefined
    const record = this.recordByIdSync(id)
    return record === undefined ? undefined : this.toFsWorld(record)
  }

  fsWorldForWorkspace(workspaceId: string): WorkspaceWorld | undefined {
    if (!this.#ready) return undefined
    const record = this.recordByIdSync(workspaceId)
    return record === undefined ? undefined : this.toFsWorld(record)
  }

  subprocessFor(cwd: string | undefined, reservedAnchorRoots: readonly string[]): SubprocessRuntime | undefined {
    if (!this.#ready) {
      if (cwd !== undefined && reservedAnchorRoots.some(root => isPathUnderAnchor(root, cwd))) {
        throw new Error('subprocess-ssh: workspace routing is unavailable while the workspace runtime is not ready (anchor path fails closed)')
      }
      return undefined
    }
    const record = this.recordByAnchorSync(cwd)
    if (record === undefined) return undefined
    return this.sshWorldForRecord(record)?.subprocess
  }

  subprocessForWorkspace(workspaceId: string): SubprocessRuntime | undefined {
    if (!this.#ready) return undefined
    const record = this.recordByIdSync(workspaceId)
    return record === undefined ? undefined : this.sshWorldForRecord(record)?.subprocess
  }

  remoteCwdFor(cwd: string): string {
    const record = this.recordByAnchorSync(cwd)
    if (record?.anchor === undefined) return cwd
    return translateAnchorPath(record.anchor.path, record.location.root, cwd)
  }

  remoteAnchorFor(cwd: string | undefined): { anchorPath: string; remoteRoot: string } | undefined {
    const record = this.recordByAnchorSync(cwd)
    if (record?.anchor === undefined) return undefined
    return { anchorPath: record.anchor.path, remoteRoot: record.location.root }
  }

  async evict(workspaceId: string): Promise<void> {
    const existing = this.#worlds.get(workspaceId)
    if (existing === undefined) return
    this.#worlds.delete(workspaceId)
    await existing.subprocess.close().catch(() => {})
  }

  async evictAll(): Promise<void> {
    const list = [...this.#worlds.values()]
    this.#worlds.clear()
    await Promise.allSettled(list.map(w => w.subprocess.close()))
  }

  async dispose(): Promise<void> {
    this.#unsubLedger()
    await this.evictAll()
  }
}

export function mountWorkspaceSeam(ctx: Context, pool: WorkspaceWorldPool): WorkspaceWorldPool {
  ctx.provide('hardsshSeam', pool)
  ctx.effect(() => () => { void pool.dispose() }, 'dsh-hardssh: seam world pool')
  return pool
}
