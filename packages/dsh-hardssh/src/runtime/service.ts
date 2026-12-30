/**
 * Universal WorkspaceRuntime service (M2/M3): resolves local/remote execution
 * targets with one WorkspaceTarget contract and exposes the SDK adapters,
 * staging, and reference-counted port forwarding without leaking the engine,
 * vault, or credentials to third-party plugins.
 *
 * @module dsh-hardssh/runtime/service
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { FsError, type FileSystem, type FsTarget } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { readFile, writeFile } from 'node:fs/promises'
import { posix, resolve as resolveLocalPath } from 'node:path'
import type { WorkspaceCore } from './workspace-core.ts'
import type { SshEngine } from '../ssh/engine.ts'
import type { WorkspaceRecord } from './workspace-model.ts'
import {
  isPathUnderAnchor,
  normalizeComparisonPath,
  reverseTranslateAnchorPath,
  translateAnchorPath,
} from '../shared/path-utils.ts'
import { runWithWorkspace } from './call-context.ts'
import { toWorkspaceEntry } from './workspace-store.ts'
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
import { createFsPromisesAdapter } from '../sdk/fs-promises-adapter.ts'
import { createChildProcessAdapter } from '../sdk/child-process-adapter.ts'
import { StagingManager } from '../sdk/staging-manager.ts'
import { PortForwardManager } from '../sdk/port-forward.ts'

export interface WorkspaceRuntimeServiceDeps {
  core: WorkspaceCore
  /** Shared SSH engine (used for transfers/tunnels; never exposed to plugins). */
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

/** One concrete target bound to an existing workspace connection. */
class ResolvedWorkspaceTarget implements WorkspaceTarget {
  readonly kind: 'local' | 'remote'
  readonly backendKind: string
  readonly workspaceId: string
  readonly platform: 'posix' | 'win32'
  readonly root: string
  readonly anchorPath?: string
  readonly fs: FileSystem
  readonly subprocess: SubprocessRuntime
  private readonly alias: string | undefined
  private readonly service: WorkspaceRuntimeServiceImpl
  private staging: StagingManager | undefined
  private readonly stateListeners = new Set<(state: RuntimeConnectionState) => void>()
  private state: RuntimeConnectionState = 'connected'
  private readonly stateUnsubscribe?: () => void

  constructor(service: WorkspaceRuntimeServiceImpl, options: {
    kind: 'local' | 'remote'
    backendKind: string
    workspaceId: string
    platform: 'posix' | 'win32'
    root: string
    anchorPath?: string
    fs: FileSystem
    subprocess: SubprocessRuntime
    alias?: string
    subscribeState?: (listener: (state: RuntimeConnectionState) => void) => () => void
  }) {
    this.service = service
    this.kind = options.kind
    this.backendKind = options.backendKind
    this.workspaceId = options.workspaceId
    this.platform = options.platform
    this.root = options.root
    this.anchorPath = options.anchorPath
    this.fs = options.fs
    this.subprocess = options.subprocess
    this.alias = options.alias
    if (options.alias !== undefined && options.subscribeState !== undefined) {
      this.stateUnsubscribe = options.subscribeState(state => { this.setState(state) })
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
    return createFsPromisesAdapter(this.fs, {
      cwd: this.root,
      platform: this.kind === 'remote' ? 'posix' : this.platform,
    })
  }

  childProcess(): ChildProcessAdapter {
    return createChildProcessAdapter(this)
  }

  readonly transfer = {
    uploadFile: async (localPath: string, remotePath: string, opts?: TransferOptions): Promise<void> => {
      const engine = this.service.engineFor(this.alias)
      if (this.kind === 'remote' && engine !== undefined && this.alias !== undefined) {
        await engine.upload(this.alias, localPath, remotePath, false, opts?.onProgress === undefined
          ? undefined
          : progress => opts.onProgress!({ transferred: progress.transferred, total: progress.total, percent: progress.percent }), opts?.signal)
        return
      }
      const bytes = await readFile(localPath, { signal: opts?.signal })
      const target = await this.fs.resolve(remotePath, { cwd: this.root, signal: opts?.signal })
      await this.fs.writeBytes(target, bytes, undefined, opts?.signal)
      opts?.onProgress?.({ transferred: bytes.length, total: bytes.length, percent: 100 })
    },
    downloadFile: async (remotePath: string, localPath: string, opts?: TransferOptions): Promise<void> => {
      const engine = this.service.engineFor(this.alias)
      if (this.kind === 'remote' && engine !== undefined && this.alias !== undefined) {
        await engine.download(this.alias, remotePath, localPath, opts?.onProgress === undefined
          ? undefined
          : progress => opts.onProgress!({ transferred: progress.transferred, total: progress.total, percent: progress.percent }), opts?.signal)
        return
      }
      const target = await this.fs.resolve(remotePath, { cwd: this.root, signal: opts?.signal })
      const bytes = await this.fs.readBytes(target, opts?.signal, 512 * 1024 * 1024)
      await writeFile(localPath, bytes, { signal: opts?.signal })
      opts?.onProgress?.({ transferred: bytes.length, total: bytes.length, percent: 100 })
    },
    stageToLocalTemp: async (remotePath: string, opts?: StageOptions): Promise<StagedFileHandle> => {
      this.staging ??= new StagingManager(this, { stagingRoot: this.service.stagingRoot, now: this.service.now })
      return await this.staging.stageToLocalTemp(remotePath, opts)
    },
  }

  readonly network = {
    forwardPort: async (remotePort: number, opts?: ForwardPortOptions): Promise<ForwardedPortHandle> => {
      if (this.kind !== 'remote' || this.alias === undefined) {
        throw new FsError('port forwarding is only available for remote workspaces', 'FS_IO_ERROR')
      }
      return await this.service.forwardPort(this.alias, remotePort, opts)
    },
  }

  getState(): RuntimeConnectionState {
    return this.state
  }

  onStateChange(listener: (state: RuntimeConnectionState) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  /** Internal state update hook (connection lifecycle can drive this later). */
  setState(next: RuntimeConnectionState): void {
    if (this.state === next) return
    this.state = next
    for (const listener of [...this.stateListeners]) {
      try { listener(next) } catch { /* listener isolation */ }
    }
  }

  dispose(): void {
    this.stateUnsubscribe?.()
    void this.staging?.dispose().catch(() => undefined)
    this.staging = undefined
    this.stateListeners.clear()
  }
}

/** Cordis service implementation of the public WorkspaceRuntimeService. */
export class WorkspaceRuntimeServiceImpl extends Service implements WorkspaceRuntimeService {
  private readonly backends = new Map<string, RuntimeBackend>()
  private readonly forwardManagers = new Map<string, PortForwardManager>()
  private readonly targets = new Set<ResolvedWorkspaceTarget>()
  private readonly localTargetCache = new Map<string, WorkspaceTarget>()
  private readonly sharedLocalFs: FileSystem
  private readonly sharedLocalSubprocess: SubprocessRuntime
  readonly stagingRoot: string | undefined
  readonly now: (() => number) | undefined
  readonly core: WorkspaceCore
  readonly engine: SshEngine | undefined
  private readonly deps: WorkspaceRuntimeServiceDeps

  constructor(ctx: Context, deps: WorkspaceRuntimeServiceDeps) {
    super(ctx, 'workspaceRuntime')
    this.deps = deps
    this.core = deps.core
    this.engine = deps.engine
    this.stagingRoot = deps.stagingRoot
    this.now = deps.now
    this.sharedLocalFs = deps.localFs ?? new LocalFileSystem(ctx.isolate('fs'), {
      cwd: process.cwd(),
      diffBasisMaxBytes: 10 * 1024 * 1024,
    })
    this.sharedLocalSubprocess = deps.localSubprocess ?? new LocalSubprocessRuntime(ctx.isolate('subprocess'))
  }

  internalEngine(): SshEngine | undefined { return this.engine }

  engineFor(alias: string | undefined): SshEngine | undefined {
    return alias === undefined ? undefined : this.engine
  }

  async forwardPort(alias: string, remotePort: number, opts?: ForwardPortOptions): Promise<ForwardedPortHandle> {
    let manager = this.forwardManagers.get(alias)
    if (manager === undefined) {
      manager = new PortForwardManager({ alias, engine: this.engine as never })
      this.forwardManagers.set(alias, manager)
    }
    return await manager.forwardPort(remotePort, opts)
  }

  private localTarget(root: string): WorkspaceTarget {
    if (this.deps.localTarget !== undefined) return this.deps.localTarget(root)
    const key = normalizeComparisonPath(root)
    let target = this.localTargetCache.get(key)
    if (target === undefined) {
      target = new ResolvedWorkspaceTarget(this, {
        kind: 'local',
        backendKind: 'local',
        workspaceId: 'local',
        platform: targetPlatform(),
        root,
        fs: this.sharedLocalFs,
        subprocess: this.sharedLocalSubprocess,
      })
      this.localTargetCache.set(key, target)
    }
    return target
  }

  private stateSubscription(alias: string | undefined): ((listener: (state: RuntimeConnectionState) => void) => () => void) | undefined {
    if (alias === undefined || this.engine === undefined || typeof this.engine.onConnectionState !== 'function') return undefined
    return (listener) => this.engine!.onConnectionState((changedAlias, state) => {
      if (changedAlias === alias) listener(state)
    })
  }

  private async recordFor(query: { cwd?: string; sessionId?: string; workspaceId?: string } | undefined): Promise<WorkspaceRecord | undefined> {
    if (query?.workspaceId !== undefined) return await this.core.get(query.workspaceId)
    const cwd = query?.cwd ?? (query?.sessionId === undefined ? undefined : this.deps.sessionCwd?.(query.sessionId))
    if (cwd === undefined) return undefined
    return await this.core.findByAnchor(cwd)
  }

  async resolveTarget(query?: { cwd?: string; sessionId?: string; workspaceId?: string }): Promise<WorkspaceTarget> {
    const record = await this.recordFor(query)
    if (record === undefined) {
      const cwd = query?.cwd ?? (query?.sessionId === undefined ? undefined : this.deps.sessionCwd?.(query.sessionId))
      return this.localTarget(cwd ?? process.cwd())
    }
    const connection = await this.core.openById(record.id)
    if (connection === undefined) throw new Error(`workspaceRuntime: workspace '${record.id}' has no open connection`)
    const fs = connection.get('workspace.fs') as FileSystem | undefined
    const subprocess = connection.get('workspace.process') as SubprocessRuntime | undefined
    if (fs === undefined || subprocess === undefined) {
      throw new Error(`workspaceRuntime: workspace '${record.id}' does not provide fs+process capabilities`)
    }
    const isLocal = record.provider.id === 'local'
    const alias = record.provider.connectionRef?.id
    const target = new ResolvedWorkspaceTarget(this, {
      kind: isLocal ? 'local' : 'remote',
      backendKind: record.provider.id,
      workspaceId: record.id,
      platform: isLocal ? targetPlatform() : 'posix',
      root: record.location.root,
      ...(record.anchor === undefined ? {} : { anchorPath: record.anchor.path }),
      fs,
      subprocess,
      ...(alias === undefined ? {} : { alias }),
      subscribeState: this.stateSubscription(alias),
    })
    this.targets.add(target)
    return target
  }

  matchAnchor(path: string): WorkspaceEntry | undefined {
    const snapshot = this.core.ledger.snapshotSync()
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
    return this.core.ledger.snapshotSync().records.map(toWorkspaceEntry)
  }

  registerBackend(backend: RuntimeBackend): () => void {
    this.backends.set(backend.kind, backend)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.backends.get(backend.kind) === backend) this.backends.delete(backend.kind)
    }
  }

  registeredBackends(): RuntimeBackend[] {
    return [...this.backends.values()]
  }

  runWithWorkspace<T>(workspaceId: string, fn: () => T): T {
    return runWithWorkspace(workspaceId, fn)
  }

  async dispose(): Promise<void> {
    for (const target of [...this.targets]) target.dispose()
    this.targets.clear()
    await Promise.allSettled([...this.forwardManagers.values()].map(manager => manager.dispose()))
    this.forwardManagers.clear()
    await Promise.allSettled([...this.backends.values()].map(backend => backend.dispose()))
    this.backends.clear()
    for (const target of this.localTargetCache.values()) {
      if (target instanceof ResolvedWorkspaceTarget) target.dispose()
    }
    this.localTargetCache.clear()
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
