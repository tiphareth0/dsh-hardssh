/**
 * Public SDK helpers for third-party plugins.
 *
 * This module only re-exports the concrete implementation helpers and the
 * shared runtime contracts. The `WorkspaceRuntimeService` implementation lives
 * in `src/runtime/service.ts`; nothing here instantiates it or exposes the
 * underlying SSH engine/vault.
 *
 * @module dsh-hardssh/sdk
 */
export {
  createFsPromisesAdapter,
  fsErrorToNodeErrno,
} from './fs-promises-adapter.ts'
export type {
  FsPromisesAdapterHooks,
  FsPromisesAdapterOptions,
} from './fs-promises-adapter.ts'

export { createChildProcessAdapter } from './child-process-adapter.ts'
export type {
  ChildProcessExecFileOptions,
  ChildProcessExecFilePromise,
  ChildProcessExecFileResult,
  ChildProcessLike,
  ChildProcessSpawnOptions,
} from './child-process-adapter.ts'

export {
  StagingManager,
  safeStagingBasename,
  stagingHash,
} from './staging-manager.ts'
export type {
  StagingDownload,
  StagingEntryInfo,
  StagingManagerOptions,
  StagingManagerTarget,
  StagingUpload,
} from './staging-manager.ts'

export {
  PortForwardManager,
  forwardPortKey,
} from './port-forward.ts'
export type {
  CloseTunnel,
  OpenTunnel,
  PortForwardManagerOptions,
  TunnelCloseRequest,
  TunnelEndpoint,
  TunnelEngineLike,
  TunnelOpenRequest,
} from './port-forward.ts'

export { createSshStdioTransport } from '../mcp-bridge/transport.ts'
export type {
  McpTransportLike,
  SshStdioTransportOptions,
} from '../mcp-bridge/transport.ts'

export type * from '../runtime/types.ts'
export {
  WorkspaceRuntimeServiceImpl,
  mountWorkspaceRuntime,
} from '../runtime/service.ts'
export type { WorkspaceRuntimeServiceDeps } from '../runtime/service.ts'
