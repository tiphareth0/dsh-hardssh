/**
 * Universal remote-execution foundation contracts (M2/M3).
 * Stable public surface for third-party plugins; the runtime implementation
 * lives in `service.ts` and never exposes the vault, raw credentials or engine.
 *
 * @module dsh-hardssh/runtime/types
 */
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

export type RuntimeConnectionState = 'connected' | 'reconnecting' | 'degraded' | 'disconnected'

export interface WorkspaceEntry {
  readonly id: string
  readonly backendKind: string
  readonly title: string
  readonly anchorPath: string
  readonly remoteRoot: string
  readonly config: Record<string, unknown>
  readonly createdAt: string
  readonly updatedAt: string
}

export interface RuntimeBackend {
  readonly kind: string
  validateConfig(config: Record<string, unknown>): Promise<void>
  open(entry: WorkspaceEntry, signal?: AbortSignal): Promise<WorkspaceTarget>
  close(workspaceId: string): Promise<void>
  dispose(): Promise<void>
}

export interface TransferOptions {
  signal?: AbortSignal
  onProgress?: (progress: { transferred: number; total: number; percent: number }) => void
}

export interface StageOptions {
  maxBytes?: number
  signal?: AbortSignal
}

export interface StagedFileHandle {
  readonly localPath: string
  readonly remotePath: string
  readonly version: string
  syncBack(opts?: { checkVersion?: boolean; signal?: AbortSignal }): Promise<{ version: string }>
  dispose(): Promise<void>
}

export interface ForwardPortOptions {
  remoteHost?: string
  localPort?: number
  signal?: AbortSignal
}

export interface ForwardedPortHandle {
  readonly localHost: string
  readonly localPort: number
  readonly url: string
  dispose(): void | Promise<void>
}

/** Minimal `node:fs/promises`-compatible surface over the active workspace. */
export interface FsPromisesAdapter {
  readFile(path: string, options?: { encoding?: string | null; signal?: AbortSignal } | string | null): Promise<Buffer | string>
  writeFile(path: string, data: string | Uint8Array, options?: { encoding?: string | null; signal?: AbortSignal } | string | null): Promise<void>
  stat(path: string, options?: { signal?: AbortSignal }): Promise<{
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
    size: number
    mode: number
    mtimeMs: number
    mtime: Date
  }>
  lstat(path: string, options?: { signal?: AbortSignal }): Promise<{
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
    size: number
    mode: number
    mtimeMs: number
    mtime: Date
  }>
  readdir(path: string, options?: { withFileTypes?: boolean; signal?: AbortSignal }): Promise<unknown[]>
  mkdir(path: string, options?: { recursive?: boolean; signal?: AbortSignal }): Promise<void>
  rm(path: string, options?: { recursive?: boolean; force?: boolean; signal?: AbortSignal }): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  realpath(path: string): Promise<string>
  access(path: string, mode?: number): Promise<void>
}

export interface ChildProcessAdapter {
  spawn(command: string, args?: readonly string[], options?: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio?: unknown
    signal?: AbortSignal
    shell?: boolean
  }): unknown
  execFile(command: string, args?: readonly string[], options?: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
    timeout?: number
    maxBuffer?: number
  }): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> & { stdout?: unknown; stderr?: unknown; on?: unknown }
}

/** Uniform execution target: local or remote (SSH) behind one contract. */
export interface WorkspaceTarget {
  readonly kind: 'local' | 'remote'
  readonly backendKind: string
  readonly workspaceId: string
  readonly platform: 'posix' | 'win32'
  readonly root: string
  readonly anchorPath?: string

  readonly fs: FileSystem
  readonly subprocess: SubprocessRuntime

  toTargetPath(inputPath: string): string
  toAnchorPath(targetPath: string): string | undefined

  fsPromises(): FsPromisesAdapter
  childProcess(): ChildProcessAdapter

  readonly transfer: {
    uploadFile(localPath: string, remotePath: string, opts?: TransferOptions): Promise<void>
    downloadFile(remotePath: string, localPath: string, opts?: TransferOptions): Promise<void>
    stageToLocalTemp(remotePath: string, opts?: StageOptions): Promise<StagedFileHandle>
  }

  readonly network: {
    forwardPort(remotePort: number, opts?: ForwardPortOptions): Promise<ForwardedPortHandle>
  }

  getState(): RuntimeConnectionState
  onStateChange(listener: (state: RuntimeConnectionState) => void): () => void
}

/** The single public Cordis service exposed by the foundation. */
export interface WorkspaceRuntimeService {
  resolveTarget(query?: { cwd?: string; sessionId?: string; workspaceId?: string }): Promise<WorkspaceTarget>
  matchAnchor(path: string): WorkspaceEntry | undefined
  listWorkspaces(): WorkspaceEntry[]
  registerBackend(backend: RuntimeBackend): () => void
  runWithWorkspace<T>(workspaceId: string, fn: () => T): T
}
