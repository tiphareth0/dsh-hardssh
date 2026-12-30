/**
 * The `ctx.subprocess` switch row: provides the generic WorkspaceCore-routing
 * subprocess facade in the host scope. The local runtime is mounted in an
 * isolated child scope; each spawn resolves by cwd through the same workspace
 * router used by the filesystem seam.
 *
 * A bound connection supplies `workspace.process`. Before the core is ready,
 * or for an unowned cwd beneath the managed SSH anchor root, spawning fails
 * closed rather than executing on the client machine.
 *
 * @module dsh-hardssh/subprocess
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { anchorRoot, isPathUnderAnchor } from './ledger.ts'
import { SwitchSubprocessRuntime } from './switch/switch-subprocess.ts'
import { translateAnchorPath } from './switch/anchor-path.ts'
import type { WorkspaceCore } from './runtime/workspace-core.ts'
import type { WorkspaceRecord } from './runtime/workspace-model.ts'
import { bindHardsshHealthFeature } from './runtime/health.ts'

/** Stable cordis plugin name. */
export const name = 'hardssh-subprocess'

/** No hard WorkspaceCore inject: this replacement row must always mount its
 * local fallback after cordis.patch.yml disables the deployment subprocess. */
export const inject: string[] = []

/** The record behind a router connection (sync snapshot lookup). */
function genericRecordFor(core: WorkspaceCore, id: string): WorkspaceRecord | undefined {
  return core.ledger.snapshotSync().records.find(record => record.id === id)
}

/** Resolve the subprocess runtime owning a cwd, or undefined when local. */
export function genericSubprocessFor(
  core: WorkspaceCore,
  cwd: string | undefined,
  reservedAnchorRoots: readonly string[],
): SubprocessRuntime | undefined {
  if (!core.isReady()) {
    if (cwd !== undefined && reservedAnchorRoots.some(root => isPathUnderAnchor(root, cwd))) {
      throw new Error('subprocess-ssh: workspace routing is unavailable while the generic workspace core is not ready (anchor path fails closed)')
    }
    return undefined
  }
  const connection = core.router.fromAnchor(cwd)
  if (connection === undefined) return undefined
  const record = genericRecordFor(core, connection.workspaceId)
  if (record === undefined) throw new Error(`subprocess-workspace: routed workspace '${connection.workspaceId}' is missing from the ledger`)
  const runtime = connection.get('workspace.process') as SubprocessRuntime | undefined
  if (runtime === undefined) throw new Error(`subprocess-workspace: workspace '${record.id}' provides no workspace.process capability`)
  return runtime
}

/** Rewrite a client-side anchor cwd into the workspace's remote root.
 *
 *  The same ledger answer `genericSubprocessFor` routes on, so the runtime and
 *  the cwd it receives can never come from different workspaces. A cwd that is
 *  already a remote path (or is not under any anchor) is returned unchanged.
 *  Exported so the assembly fixtures wire the seam exactly like this row does. */
export function genericRemoteCwdFor(core: WorkspaceCore, cwd: string): string {
  const connection = core.router.fromAnchor(cwd)
  if (connection === undefined) return cwd
  const record = genericRecordFor(core, connection.workspaceId)
  if (record === undefined || record.anchor === undefined) return cwd
  return translateAnchorPath(record.anchor.path, record.location.root, cwd)
}

/** Resolve the runtime for an ambient workspace id (ALS fallback). */
export function genericSubprocessForWorkspace(core: WorkspaceCore, workspaceId: string): SubprocessRuntime | undefined {
  if (!core.isReady()) return undefined
  const resolution = core.router.resolveRoute({ workspaceId, path: '/' })
  const connection = resolution?.connection ?? core.router.fromAnchor(core.ledger.snapshotSync().records.find(record => record.id === workspaceId)?.anchor?.path)
  return connection?.get('workspace.process') as SubprocessRuntime | undefined
}

/** Anchor/remote-root pair for a cwd (enables argv/env anchor translation). */
export function genericRemoteAnchorFor(core: WorkspaceCore, cwd: string | undefined): { anchorPath: string; remoteRoot: string } | undefined {
  if (cwd === undefined) return undefined
  const connection = core.router.fromAnchor(cwd)
  if (connection === undefined) return undefined
  const record = genericRecordFor(core, connection.workspaceId)
  if (record?.anchor === undefined) return undefined
  return { anchorPath: record.anchor.path, remoteRoot: record.location.root }
}

/** Mount the generic switching subprocess facade. */
export function apply(ctx: Context): void {
  const localCtx = ctx.isolate('subprocess')
  const localSubprocess = new LocalSubprocessRuntime(localCtx)
  const workspaceCore = (): WorkspaceCore | undefined => ctx.get('workspaceCore') as WorkspaceCore | undefined
  const anchorRootDir = anchorRoot()
  const atMount = workspaceCore()
  const setHealth = bindHardsshHealthFeature(ctx, 'subprocessRouting', atMount?.isReady() === true
    ? { state: 'ready' }
    : { state: 'degraded', reason: atMount === undefined ? 'workspaceCore is unavailable; local subprocess fallback is active' : 'workspaceCore is still initializing; local subprocess fallback is active' })
  let warnedUnready = false
  const markReady = (): void => { setHealth({ state: 'ready' }) }

  // Keep health accurate before the first spawn, and across core HMR cycles.
  // Feature binding itself is provider-free; only the main entry owns the
  // hardsshHealth service.
  ctx.inject(['workspaceCore'], (scoped) => {
    const core = scoped.workspaceCore as WorkspaceCore
    let active = true
    if (core.isReady()) markReady()
    else {
      setHealth({ state: 'degraded', reason: 'workspaceCore is still initializing; local subprocess fallback is active' })
      void core.whenReady().then(
        () => { if (active) markReady() },
        (error: unknown) => {
          if (active) setHealth({ state: 'degraded', reason: `workspaceCore failed: ${error instanceof Error ? error.message : String(error)}; local subprocess fallback is active` })
        },
      )
    }
    return () => {
      active = false
      setHealth({ state: 'degraded', reason: 'workspaceCore is unavailable; local subprocess fallback is active' })
    }
  })

  new SwitchSubprocessRuntime(ctx, {
    local: localSubprocess,
    // `undefined` means LOCAL. Returning the local runtime here instead would
    // force the facade to identity-compare it against `deps.local`, and that
    // comparison is not reliable for a container-provided service — it once
    // made the client-search refusal fire for local sessions and broke
    // glob/grep in every session.
    worldFor: (cwd) => {
      const ws = workspaceCore()
      if (ws === undefined || !ws.isReady()) {
        setHealth({
          state: 'degraded',
          reason: ws === undefined ? 'workspaceCore is unavailable; local subprocess fallback is active' : 'workspaceCore failed or is still initializing; local subprocess fallback is active',
        })
        if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
          if (!warnedUnready) {
            warnedUnready = true
            console.warn('[dsh-hardssh] subprocess routing is not ready — local subprocess remains available, but execution beneath the workspace anchor root is refused')
          }
          throw new Error('subprocess-ssh: workspace routing is unavailable while the generic workspace core is not ready (anchor path fails closed)')
        }
        return undefined
      }
      markReady()
      const runtime = genericSubprocessFor(ws, cwd, [anchorRootDir])
      if (runtime !== undefined) return runtime
      if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
        throw new Error(`subprocess-ssh: '${cwd}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`)
      }
      return undefined
    },
    worldForWorkspace: (workspaceId) => {
      const ws = workspaceCore()
      if (ws === undefined || !ws.isReady()) return undefined
      return genericSubprocessForWorkspace(ws, workspaceId)
    },
    // The runtime above is chosen by cwd; the cwd it RECEIVES must be the
    // server's, not the client anchor that selected it (a POSIX backend reads
    // an absolute anchor as a server path, so the remote command would cd into
    // a directory that does not exist on the host).
    remoteCwd: (cwd) => {
      const ws = workspaceCore()
      if (cwd === undefined || ws === undefined || !ws.isReady()) return cwd
      return genericRemoteCwdFor(ws, cwd)
    },
    remoteAnchor: (cwd) => {
      const ws = workspaceCore()
      if (ws === undefined || !ws.isReady()) return undefined
      return genericRemoteAnchorFor(ws, cwd)
    },
  })
}
