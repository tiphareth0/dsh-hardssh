/**
 * The `ctx.subprocess` switch row: routes subprocess spawns between the local
 * runtime and the SSH workspace worlds cached in `hardsshSeam`.
 *
 * @module dsh-hardssh/subprocess
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { anchorRoot, isPathUnderAnchor } from './ledger.ts'
import { SwitchSubprocessRuntime } from './switch/switch-subprocess.ts'
import type { WorkspaceWorldPool } from './runtime/world-pool.ts'
import { bindHardsshHealthFeature } from './runtime/health.ts'

/** Stable cordis plugin name. */
export const name = 'hardssh-subprocess'

/** No hard seam inject: local fallback must always stay mounted. */
export const inject: string[] = []

export function genericSubprocessFor(
  pool: WorkspaceWorldPool,
  cwd: string | undefined,
  reservedAnchorRoots: readonly string[],
): SubprocessRuntime | undefined {
  return pool.subprocessFor(cwd, reservedAnchorRoots)
}

export function genericRemoteCwdFor(pool: WorkspaceWorldPool, cwd: string): string {
  return pool.remoteCwdFor(cwd)
}

export function genericSubprocessForWorkspace(pool: WorkspaceWorldPool, workspaceId: string): SubprocessRuntime | undefined {
  return pool.subprocessForWorkspace(workspaceId)
}

export function genericRemoteAnchorFor(pool: WorkspaceWorldPool, cwd: string | undefined): { anchorPath: string; remoteRoot: string } | undefined {
  return pool.remoteAnchorFor(cwd)
}

/** Mount the switching subprocess facade. */
export function apply(ctx: Context): void {
  const localCtx = ctx.isolate('subprocess')
  const localSubprocess = new LocalSubprocessRuntime(localCtx)
  const seam = (): WorkspaceWorldPool | undefined => ctx.get('hardsshSeam') as WorkspaceWorldPool | undefined
  const anchorRootDir = anchorRoot()
  const atMount = seam()
  const setHealth = bindHardsshHealthFeature(ctx, 'subprocessRouting', atMount?.isReady() === true
    ? { state: 'ready' }
    : { state: 'degraded', reason: atMount === undefined ? 'workspace runtime is unavailable; local subprocess fallback is active' : 'workspace runtime is still initializing; local subprocess fallback is active' })
  let warnedUnready = false
  const markReady = (): void => { setHealth({ state: 'ready' }) }

  ctx.inject(['hardsshSeam'], (scoped) => {
    const pool = scoped.hardsshSeam as WorkspaceWorldPool
    let active = true
    if (pool.isReady()) markReady()
    else {
      setHealth({ state: 'degraded', reason: 'workspace runtime is still initializing; local subprocess fallback is active' })
      void pool.whenReady().then(
        () => { if (active) markReady() },
        (error: unknown) => {
          if (active) setHealth({ state: 'degraded', reason: `workspace runtime failed: ${error instanceof Error ? error.message : String(error)}; local subprocess fallback is active` })
        },
      )
    }
    return () => {
      active = false
      setHealth({ state: 'degraded', reason: 'workspace runtime is unavailable; local subprocess fallback is active' })
    }
  })

  new SwitchSubprocessRuntime(ctx, {
    local: localSubprocess,
    worldFor: (cwd) => {
      const pool = seam()
      if (pool === undefined || !pool.isReady()) {
        setHealth({
          state: 'degraded',
          reason: pool === undefined ? 'workspace runtime is unavailable; local subprocess fallback is active' : 'workspace runtime failed or is still initializing; local subprocess fallback is active',
        })
        if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
          if (!warnedUnready) {
            warnedUnready = true
            console.warn('[dsh-hardssh] subprocess routing is not ready — local subprocess remains available, but execution beneath the workspace anchor root is refused')
          }
          throw new Error('subprocess-ssh: workspace routing is unavailable while the workspace runtime is not ready (anchor path fails closed)')
        }
        return undefined
      }
      markReady()
      const runtime = pool.subprocessFor(cwd, [anchorRootDir])
      if (runtime !== undefined) return runtime
      if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
        throw new Error(`subprocess-ssh: '${cwd}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`)
      }
      return undefined
    },
    worldForWorkspace: (workspaceId) => {
      const pool = seam()
      if (pool === undefined || !pool.isReady()) return undefined
      return pool.subprocessForWorkspace(workspaceId)
    },
    remoteCwd: (cwd) => {
      const pool = seam()
      if (cwd === undefined || pool === undefined || !pool.isReady()) return cwd
      return pool.remoteCwdFor(cwd)
    },
    remoteAnchor: (cwd) => {
      const pool = seam()
      if (pool === undefined || !pool.isReady()) return undefined
      return pool.remoteAnchorFor(cwd)
    },
  })
}
