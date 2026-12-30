/**
 * Universal WorkspaceRuntime service (M2/M3): resolves local/remote execution
 * targets with one WorkspaceTarget contract and exposes the SDK adapters,
 * staging, and reference-counted port forwarding without leaking the engine,
 * vault, or credentials to third-party plugins.
 *
 * @module dsh-hardssh/runtime/service
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { FsError, type FileSystem } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { mkdir as localMkdir, readFile, rm as localRm, writeFile } from 'node:fs/promises'
import { posix, resolve as resolveLocalPath } from 'node:path'
import type { SshEngine } from '../ssh/engine.ts'
import type { WorkspaceLedger } from './workspace-ledger.ts'
import type { WorkspaceRecord } from './workspace-model.ts'
import type { WorkspaceWorldPool } from './world-pool.ts'
import {
  isPathUnderAnchor,
  normalizeComparisonPath,
  reverseTranslateAnchorPath,
  translateAnchorPath,
} from '../shared/path-utils.ts'
import { currentAmbientWorkspaceId, runWithWorkspace } from './call-context.ts'
import type {
  FsPromisesAdapter,
  ChildProcessAdapter,
  ForwardPortOptions,
  ForwardedPortHandle,
  RuntimeBackend,
  RuntimeConnectionState,
  StageOptions,
  StagedFileHandle,
  TransferOptions,
  WorkspaceEntry,
  WorkspaceRuntimeService,
  WorkspaceTarget,
} from './types.ts'
import { createFsPromisesAdapter, type FsPromisesAdapterHooks } from '../sdk/fs-promises-adapter.ts'
import { createChildProcessAdapter } from '../sdk/child-process-adapter.ts'
import { StagingManager } from '../sdk/staging-manager.ts'
import { PortForwardManager } from '../sdk/port-forward.ts'

/** Convert a persisted workspace record into the public WorkspaceEntry shape. */
export function toWorkspaceEntry(record: WorkspaceRecord): WorkspaceEntry {
  const alias = record.provider.connectionRef?.alias ?? record.provider.connectionRef?.id
  return {
    id: record.id,
    backendKind: record.provider.id,
    title: record.title,
    anchorPath: record.anchor?.path ?? '',
    remoteRoot: record.location.root,
    config: {
      ...(record.location.options ?? {}),
      ...(alias === undefined ? {} : { alias }),
      ...(record.extensions ?? {}),
    },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

export interface WorkspaceRuntimeServiceDeps {
  /** Single persisted workspace ledger. */
  ledger: WorkspaceLedger
  /** Shared SSH world pool (reuses the same fs/subprocess instances as the seams). */
  worldPool?: WorkspaceWorldPool
  /** Optional custom SSH world factory for unit tests. */
  resolveSshWorld?: (record: WorkspaceRecord) => { fs: FileSystem; subprocess: SubprocessRuntime } | undefined
  /** Shared SSH engine (used internally for transfers/tunnels; never exposed to plugins). */
  engine?: SshEngine
  /** Resolve a session id to its cwd (the session service is wired by the host). */
  sessionCwd?: (sessionId: string) => string | undefined
  /** Optional local target factory (tests / custom local sandbox). */
  localTarget?: (root: string) => WorkspaceTarget
  /** Optional local file-system / subprocess constructors for tests. */
  localFs?: FileSystem
  localSubprocess?: SubprocessRuntime
  stagingRoot?: string
  now?: () => number
}

function targetPlatform(): 'posix' | 'win32' {
  return process.platform === 'win32' ? 'win32' : 'posix'
}

interface ResolvedTargetInternals {
  readonly kind: 'local' | 'remote'
  readonly backendKind: string
  readonly workspaceId: string
  readonly platform: 'posix' | 'win32'
  readonly root: string
  readonly anchorPath?: string
  readonly fs: FileSystem
  readonly subprocess: SubprocessRuntime
  readonly alias?: string
  readonly engine?: SshEngine
  readonly stagingRoot?: string
  readonly now?: () => number
  readonly initialState: RuntimeConnectionState
  readonly forwardPort: (alias: string, remotePort: number, opts?: ForwardPortOptions) => Promise<ForwardedPortHandle>
  readonly subscribeState?: (listener: (state: RuntimeConnectionState) => void) => () => void
}

/** One concrete target bound to an existing workspace connection.
 *  All privileged dependencies (engine, forwarder, staging manager) live in
 *  ECMAScript `#private` slots so third-party plugins cannot reflect them out. */
class ResolvedWorkspaceTarget implements WorkspaceTarget {
  readonly kind: 'local' | 'remote'
  readonly backendKind: string
  readonly workspaceId: string
  readonly platform: 'posix' | 'win32'
  readonly root: string
  readonly anchorPath?: string
  readonly fs: FileSystem
  readonly subprocess: SubprocessRuntime

  readonly #alias: string | undefined
  readonly #engine: SshEngine | undefined
  readonly #stagingRoot: string | undefined
  readonly #now: (() => number) | undefined
  readonly #forwardPort: (alias: string, remotePort: number, opts?: ForwardPortOptions) => Promise<ForwardedPortHandle>
  readonly #stateListeners = new Set<(state: RuntimeConnectionState) => void>()
  #staging: StagingManager | undefined
  #state: RuntimeConnectionState
  #stateUnsubscribe: (() => void) | undefined

  constructor(options: ResolvedTargetInternals) {
    this.kind = options.kind
    this.backendKind = options.backendKind
    this.workspaceId = options.workspaceId
    this.platform = options.platform
    this.root = options.root
    this.anchorPath = options.anchorPath
    this.fs = options.fs
    this.subprocess = options.subprocess
    this.#alias = options.alias
    this.#engine = options.engine
    this.#stagingRoot = options.stagingRoot
    this.#now = options.now
    this.#forwardPort = options.forwardPort
    this.#state = options.initialState
    if (options.alias !== undefined && options.subscribeState !== undefined) {
      this.#stateUnsubscribe = options.subscribeState(state => { this.#setState(state) })
    }
  }

  toTargetPath(inputPath: string): string {
    if (this.kind === 'remote') {
      if (this.anchorPath !== undefined && isPathUnderAnchor(this.anchorPath, inputPath)) {
        return translateAnchorPath(this.anchorPath, this.root, inputPath)
      }
      if (inputPath.startsWith('/')) return posix.resolve(inputPath)
      return posix.resolve(this.root, inputPath)
    }
    return resolveLocalPath(this.root, inputPath)
  }

  toAnchorPath(targetPath: string): string | undefined {
    if (this.kind === 'local') return targetPath
    if (this.anchorPath === undefined) return undefined
    return reverseTranslateAnchorPath(this.anchorPath, this.root, targetPath)
  }

  fsPromises(): FsPromisesAdapter {
    const hooks: FsPromisesAdapterHooks = this.kind === 'remote' && this.#engine !== undefined && this.#alias !== undefined
      ? {
          mkdir: async (canonicalPath, opts) => {
            // Re-validate confinement through this.fs.resolve before calling engine.mkdir.
            const resolved = await this.fs.resolve(canonicalPath, { cwd: this.root, signal: opts.signal })
            await this.#engine!.mkdir(this.#alias!, this.fs.processPath(resolved), opts.signal)
          },
          rmdir: async (canonicalPath, opts) => {
            const resolved = await this.fs.resolve(canonicalPath, { cwd: this.root, signal: opts.signal })
            const targetPath = this.fs.processPath(resolved)
            if (posix.normalize(targetPath) === posix.normalize(this.root)) {
              throw new FsError(`cannot remove workspace root '${targetPath}'`, 'FS_PERMISSION_DENIED')
            }
            await this.#engine!.rm(this.#alias!, targetPath, opts.recursive, opts.signal)
          },
        }
      : {
          mkdir: async (canonicalPath, opts) => {
            const resolved = await this.fs.resolve(canonicalPath, { cwd: this.root, signal: opts.signal })
            await localMkdir(this.fs.processPath(resolved), { recursive: opts.recursive })
          },
          rmdir: async (canonicalPath, opts) => {
            const resolved = await this.fs.resolve(canonicalPath, { cwd: this.root, signal: opts.signal })
            const targetPath = this.fs.processPath(resolved)
            if (normalizeComparisonPath(targetPath) === normalizeComparisonPath(this.root)) {
              throw new FsError(`cannot remove workspace root '${targetPath}'`, 'FS_PERMISSION_DENIED')
            }
            await localRm(targetPath, { recursive: opts.recursive, force: true })
          },
        }
    return createFsPromisesAdapter(this.fs, {
      cwd: this.root,
      platform: this.kind === 'remote' ? 'posix' : this.platform,
      hooks,
    })
  }

  childProcess(): ChildProcessAdapter {
    return createChildProcessAdapter(this)
  }

  readonly transfer = {
    uploadFile: async (localPath: string, remotePath: string, opts?: TransferOptions): Promise<void> => {
      // Confine and canonicalize remotePath through `this.fs.resolve` so
      // third-party plugins cannot escape the workspace root or break on
      // relative paths.
      const resolved = await this.fs.resolve(remotePath, { cwd: this.root, signal: opts?.signal })
      const canonical = this.fs.processPath(resolved)
      if (this.kind === 'remote' && this.#engine !== undefined && this.#alias !== undefined) {
        await this.#engine.upload(this.#alias, localPath, canonical, false, opts?.onProgress === undefined
          ? undefined
          : progress => opts.onProgress!({ transferred: progress.transferred, total: progress.total, percent: progress.percent }), opts?.signal)
        return
      }
      const bytes = await readFile(localPath, { signal: opts?.signal })
      await this.fs.writeBytes(resolved, bytes, undefined, opts?.signal)
      opts?.onProgress?.({ transferred: bytes.length, total: bytes.length, percent: 100 })
    },
    downloadFile: async (remotePath: string, localPath: string, opts?: TransferOptions): Promise<void> => {
      const resolved = await this.fs.resolve(remotePath, { cwd: this.root, signal: opts?.signal })
      const canonical = this.fs.processPath(resolved)
      if (this.kind === 'remote' && this.#engine !== undefined && this.#alias !== undefined) {
        await this.#engine.download(this.#alias, canonical, localPath, opts?.onProgress === undefined
          ? undefined
          : progress => opts.onProgress!({ transferred: progress.transferred, total: progress.total, percent: progress.percent }), opts?.signal)
        return
      }
      const bytes = await this.fs.readBytes(resolved, opts?.signal, 512 * 1024 * 1024)
      await writeFile(localPath, bytes, { signal: opts?.signal })
      opts?.onProgress?.({ transferred: bytes.length, total: bytes.length, percent: 100 })
    },
    stageToLocalTemp: async (remotePath: string, opts?: StageOptions): Promise<StagedFileHandle> => {
      this.#staging ??= new StagingManager(this, { stagingRoot: this.#stagingRoot, now: this.#now })
      return await this.#staging.stageToLocalTemp(remotePath, opts)
    },
  }

  readonly network = {
    forwardPort: async (remotePort: number, opts?: ForwardPortOptions): Promise<ForwardedPortHandle> => {
      if (this.kind !== 'remote' || this.#alias === undefined) {
        throw new FsError('port forwarding is only available for remote workspaces', 'FS_IO_ERROR')
      }
      return await this.#forwardPort(this.#alias, remotePort, opts)
    },
  }

  getState(): RuntimeConnectionState {
    return this.#state
  }

  onStateChange(listener: (state: RuntimeConnectionState) => void): () => void {
    this.#stateListeners.add(listener)
    return () => { this.#stateListeners.delete(listener) }
  }

  #setState(next: RuntimeConnectionState): void {
    if (this.#state === next) return
    this.#state = next
    for (const listener of [...this.#stateListeners]) {
      try { listener(next) } catch { /* listener isolation */ }
    }
  }

  async dispose(): Promise<void> {
    this.#stateUnsubscribe?.()
    this.#stateUnsubscribe = undefined
    const staging = this.#staging
    this.#staging = undefined
    this.#stateListeners.clear()
    if (staging !== undefined) {
      await staging.dispose().catch(() => undefined)
    }
  }
}

/** Cordis service implementation of the public WorkspaceRuntimeService.
 *  Keeps `engine`, `ledger`, and `worldPool` in ECMAScript `#private` slots so
 *  callers receiving `ctx.workspaceRuntime` cannot access raw SSH credentials
 *  or host internals. */
export class WorkspaceRuntimeServiceImpl extends Service implements WorkspaceRuntimeService {
  readonly #backends = new Map<string, RuntimeBackend>()
  readonly #forwardManagers = new Map<string, PortForwardManager>()
  readonly #remoteTargetCache = new Map<string, ResolvedWorkspaceTarget>()
  readonly #localTargetCache = new Map<string, WorkspaceTarget>()
  readonly #hostCtx: Context
  readonly #ledger: WorkspaceLedger
  readonly #worldPool: WorkspaceWorldPool | undefined
  readonly #engine: SshEngine | undefined
  readonly #deps: WorkspaceRuntimeServiceDeps
  readonly #stagingRoot: string | undefined
  readonly #now: (() => number) | undefined
  #fallbackLocalFs: FileSystem | undefined
  #fallbackLocalSubprocess: SubprocessRuntime | undefined
  #unsubscribeLedger: (() => void) | undefined

  constructor(ctx: Context, deps: WorkspaceRuntimeServiceDeps) {
    super(ctx, 'workspaceRuntime')
    this.#hostCtx = ctx
    this.#deps = deps
    this.#ledger = deps.ledger
    this.#worldPool = deps.worldPool
    this.#engine = deps.engine
    this.#stagingRoot = deps.stagingRoot
    this.#now = deps.now
    this.#fallbackLocalFs = deps.localFs
    this.#fallbackLocalSubprocess = deps.localSubprocess
    if (typeof deps.ledger.subscribe === 'function') {
      this.#unsubscribeLedger = deps.ledger.subscribe((change) => {
        if (change.type === 'replaced') {
          this.#evictAllRemoteTargets()
        } else {
          this.#evictRemoteTargetsFor(change.record.id)
        }
      })
    }
  }

  #evictRemoteTargetsFor(workspaceId: string): void {
    const prefix = `${workspaceId}\0`
    for (const [key, target] of [...this.#remoteTargetCache.entries()]) {
      if (key.startsWith(prefix)) {
        this.#remoteTargetCache.delete(key)
        void target.dispose()
      }
    }
  }

  #evictAllRemoteTargets(): void {
    for (const target of [...this.#remoteTargetCache.values()]) {
      void target.dispose()
    }
    this.#remoteTargetCache.clear()
  }

  #localFs(): FileSystem {
    if (this.#fallbackLocalFs !== undefined) return this.#fallbackLocalFs
    // Prefer the host's sandboxed/routed `ctx.fs` so local targets honor the
    // deployment's sandbox policy instead of bypassing it via bare LocalFileSystem.
    const hostFs = this.#hostCtx.get('fs') as FileSystem | undefined
    if (hostFs !== undefined) return hostFs
    this.#fallbackLocalFs = new LocalFileSystem(this.#hostCtx.isolate('fs'), {
      cwd: process.cwd(),
      diffBasisMaxBytes: 10 * 1024 * 1024,
    })
    return this.#fallbackLocalFs
  }

  #localSubprocess(): SubprocessRuntime {
    if (this.#fallbackLocalSubprocess !== undefined) return this.#fallbackLocalSubprocess
    const hostSub = this.#hostCtx.get('subprocess') as SubprocessRuntime | undefined
    if (hostSub !== undefined) return hostSub
    this.#fallbackLocalSubprocess = new LocalSubprocessRuntime(this.#hostCtx.isolate('subprocess'))
    return this.#fallbackLocalSubprocess
  }

  #forwardPort = async (alias: string, remotePort: number, opts?: ForwardPortOptions): Promise<ForwardedPortHandle> => {
    let manager = this.#forwardManagers.get(alias)
    if (manager === undefined) {
      manager = new PortForwardManager({ alias, engine: this.#engine as never })
      this.#forwardManagers.set(alias, manager)
    }
    return await manager.forwardPort(remotePort, opts)
  }

  #localTarget(root: string): WorkspaceTarget {
    if (this.#deps.localTarget !== undefined) return this.#deps.localTarget(root)
    const key = normalizeComparisonPath(root)
    let target = this.#localTargetCache.get(key)
    if (target === undefined) {
      target = new ResolvedWorkspaceTarget({
        kind: 'local',
        backendKind: 'local',
        workspaceId: 'local',
        platform: targetPlatform(),
        root,
        fs: this.#localFs(),
        subprocess: this.#localSubprocess(),
        stagingRoot: this.#stagingRoot,
        now: this.#now,
        initialState: 'connected',
        forwardPort: this.#forwardPort,
      })
      this.#localTargetCache.set(key, target)
    }
    return target
  }

  #initialConnectionState(alias: string | undefined): RuntimeConnectionState {
    if (alias === undefined || this.#engine === undefined) return 'connected'
    if (typeof this.#engine.connectedAliases === 'function') {
      try {
        return this.#engine.connectedAliases().includes(alias) ? 'connected' : 'disconnected'
      } catch {
        return 'disconnected'
      }
    }
    return 'connected'
  }

  #stateSubscription(alias: string | undefined): ((listener: (state: RuntimeConnectionState) => void) => () => void) | undefined {
    if (alias === undefined || this.#engine === undefined || typeof this.#engine.onConnectionState !== 'function') return undefined
    return (listener) => this.#engine!.onConnectionState((changedAlias, state) => {
      if (changedAlias === alias) listener(state)
    })
  }

  async #recordFor(query: { cwd?: string; sessionId?: string; workspaceId?: string } | undefined): Promise<WorkspaceRecord | undefined> {
    if (query?.workspaceId !== undefined) return await this.#ledger.get(query.workspaceId)
    const cwd = query?.cwd ?? (query?.sessionId === undefined ? undefined : this.#deps.sessionCwd?.(query.sessionId))
    if (cwd !== undefined) return await this.#ledger.findByAnchor(cwd)
    // Ambient AsyncLocalStorage fallback when no explicit locator was passed.
    const ambientId = currentAmbientWorkspaceId()
    if (ambientId !== undefined) return await this.#ledger.get(ambientId)
    return undefined
  }

  async resolveTarget(query?: { cwd?: string; sessionId?: string; workspaceId?: string }): Promise<WorkspaceTarget> {
    const record = await this.#recordFor(query)
    if (record === undefined) {
      const cwd = query?.cwd ?? (query?.sessionId === undefined ? undefined : this.#deps.sessionCwd?.(query.sessionId))
      return this.#localTarget(cwd ?? process.cwd())
    }
    // Check custom RuntimeBackends registered via registerBackend() first.
    const customBackend = this.#backends.get(record.provider.id)
    if (customBackend !== undefined) {
      return await customBackend.open(toWorkspaceEntry(record))
    }
    const isLocal = record.provider.id === 'local'
    const alias = record.provider.connectionRef?.alias ?? record.provider.connectionRef?.id
    const cacheKey = `${record.id}\0${alias ?? ''}\0${record.location.root}`
    const cached = this.#remoteTargetCache.get(cacheKey)
    if (cached !== undefined) return cached

    let fs: FileSystem | undefined
    let subprocess: SubprocessRuntime | undefined
    if (isLocal) {
      fs = this.#localFs()
      subprocess = this.#localSubprocess()
    } else {
      const world = this.#deps.resolveSshWorld?.(record) ?? this.#worldPool?.sshWorldForRecord(record)
      fs = world?.fs
      subprocess = world?.subprocess
    }
    if (fs === undefined || subprocess === undefined) {
      throw new Error(`workspaceRuntime: workspace '${record.id}' does not provide fs+process capabilities`)
    }
    const target = new ResolvedWorkspaceTarget({
      kind: isLocal ? 'local' : 'remote',
      backendKind: record.provider.id,
      workspaceId: record.id,
      platform: isLocal ? targetPlatform() : 'posix',
      root: record.location.root,
      ...(record.anchor === undefined ? {} : { anchorPath: record.anchor.path }),
      fs,
      subprocess,
      ...(alias === undefined ? {} : { alias }),
      engine: this.#engine,
      stagingRoot: this.#stagingRoot,
      now: this.#now,
      initialState: isLocal ? 'connected' : this.#initialConnectionState(alias),
      forwardPort: this.#forwardPort,
      subscribeState: this.#stateSubscription(alias),
    })
    this.#remoteTargetCache.set(cacheKey, target)
    return target
  }

  matchAnchor(path: string): WorkspaceEntry | undefined {
    const snapshot = this.#ledger.snapshotSync()
    let best: WorkspaceRecord | undefined
    for (const record of snapshot.records) {
      if (record.anchor === undefined) continue
      if (!isPathUnderAnchor(record.anchor.path, path)) continue
      if (best?.anchor === undefined || normalizeComparisonPath(record.anchor.path).length > normalizeComparisonPath(best.anchor.path).length) {
        best = record
      }
    }
    return best === undefined ? undefined : toWorkspaceEntry(best)
  }

  listWorkspaces(): WorkspaceEntry[] {
    return this.#ledger.snapshotSync().records.map(toWorkspaceEntry)
  }

  registerBackend(backend: RuntimeBackend): () => void {
    this.#backends.set(backend.kind, backend)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.#backends.get(backend.kind) === backend) this.#backends.delete(backend.kind)
    }
  }

  registeredBackends(): RuntimeBackend[] {
    return [...this.#backends.values()]
  }

  runWithWorkspace<T>(workspaceId: string, fn: () => T): T {
    return runWithWorkspace(workspaceId, fn)
  }

  async dispose(): Promise<void> {
    this.#unsubscribeLedger?.()
    this.#unsubscribeLedger = undefined
    const remoteTargets = [...this.#remoteTargetCache.values()]
    this.#remoteTargetCache.clear()
    const localTargets = [...this.#localTargetCache.values()].filter(
      (target): target is ResolvedWorkspaceTarget => target instanceof ResolvedWorkspaceTarget,
    )
    this.#localTargetCache.clear()
    await Promise.allSettled([
      ...remoteTargets.map(target => target.dispose()),
      ...localTargets.map(target => target.dispose()),
      ...[...this.#forwardManagers.values()].map(manager => manager.dispose()),
      ...[...this.#backends.values()].map(backend => backend.dispose()),
    ])
    this.#forwardManagers.clear()
    this.#backends.clear()
  }
}

/** Mount the public `ctx.workspaceRuntime` service. */
export function mountWorkspaceRuntime(ctx: Context, deps: WorkspaceRuntimeServiceDeps): WorkspaceRuntimeServiceImpl {
  const service = new WorkspaceRuntimeServiceImpl(ctx, deps)
  ctx.effect(() => async () => { await service.dispose() }, 'dsh-hardssh: workspace runtime')
  return service
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workspaceRuntime: WorkspaceRuntimeService
  }
}

export type { WorkspaceRuntimeService, WorkspaceTarget, WorkspaceEntry } from './types.ts'
