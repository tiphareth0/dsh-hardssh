/**
 * The `ctx.fs` switch row: routes filesystem calls between the local sandboxed
 * backend and the SSH workspace worlds cached in `hardsshSeam`.
 *
 * Before the runtime is ready, or for an unowned path beneath the managed SSH
 * anchor root, access fails closed rather than touching the client filesystem.
 *
 * @module dsh-hardssh/fs
 */

import type { Context } from '@deepseek-ai/cordis'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { FsError } from '@deepseek-ai/dsh-fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { anchorRoot, isPathUnderAnchor } from './ledger.ts'
import { vaultDirectory, legacyVaultPath } from './ssh/vault.ts'
import { SwitchFileSystem, type WorkspaceWorld } from './switch/switch-fs.ts'
import type { WorkspaceWorldPool } from './runtime/world-pool.ts'
import { bindHardsshHealthFeature } from './runtime/health.ts'

/** Stable cordis plugin name. */
export const name = 'hardssh-fs'

/** Only the local sandbox policy is a hard requirement; `hardsshSeam` is
 * resolved lazily so a failed workspace surface never breaks local fs. */
export const inject = ['sandboxPolicy']

export function genericFsWorldFor(
  pool: WorkspaceWorldPool,
  cwd: string | undefined,
  reservedAnchorRoots: readonly string[],
): WorkspaceWorld | undefined {
  return pool.fsWorldFor(cwd, reservedAnchorRoots)
}

export function genericFsWorldForNamespace(pool: WorkspaceWorldPool, namespace: string): WorkspaceWorld | undefined {
  return pool.fsWorldForNamespace(namespace)
}

export function genericFsWorldForWorkspace(pool: WorkspaceWorldPool, workspaceId: string): WorkspaceWorld | undefined {
  return pool.fsWorldForWorkspace(workspaceId)
}

/**
 * Refuse an unowned path beneath the managed anchor root as `FS_NOT_FOUND`
 * so ancestor walks (e.g. `dsh-agent-instructions` probing `<dir>/.git`) keep
 * walking instead of aborting the whole run, while staying fail-closed.
 */
export function refuseUnownedAnchorPath(path: string): never {
  throw new FsError(
    `fs-ssh: '${path}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`,
    'FS_NOT_FOUND',
  )
}

export function anchorWorldFor(pool: WorkspaceWorldPool, anchorRootDir: string, path: string): WorkspaceWorld | undefined {
  const world = pool.fsWorldFor(path, [anchorRootDir])
  if (world !== undefined) return world
  if (isPathUnderAnchor(anchorRootDir, path)) refuseUnownedAnchorPath(path)
  return undefined
}

/** Mount the switching filesystem facade. */
export function apply(ctx: Context): void {
  const localCtx = ctx.isolate('fs')
  const localFs = new SandboxedFileSystem(localCtx, {
    cwd: process.env.DSH_CWD ?? process.cwd(),
    diffBasisMaxBytes: 10 * 1024 * 1024,
  })
  const seam = (): WorkspaceWorldPool | undefined => ctx.get('hardsshSeam') as WorkspaceWorldPool | undefined
  const anchorRootDir = anchorRoot()
  const atMount = seam()
  const setHealth = bindHardsshHealthFeature(ctx, 'fsRouting', atMount?.isReady() === true
    ? { state: 'ready' }
    : { state: 'degraded', reason: atMount === undefined ? 'workspace runtime is unavailable; local filesystem fallback is active' : 'workspace runtime is still initializing; local filesystem fallback is active' })
  let warnedUnready = false
  const markReady = (): void => { setHealth({ state: 'ready' }) }

  ctx.inject(['hardsshSeam'], (scoped) => {
    const pool = scoped.hardsshSeam as WorkspaceWorldPool
    let active = true
    if (pool.isReady()) markReady()
    else {
      setHealth({ state: 'degraded', reason: 'workspace runtime is still initializing; local filesystem fallback is active' })
      void pool.whenReady().then(
        () => { if (active) markReady() },
        (error: unknown) => {
          if (active) setHealth({ state: 'degraded', reason: `workspace runtime failed: ${error instanceof Error ? error.message : String(error)}; local filesystem fallback is active` })
        },
      )
    }
    return () => {
      active = false
      setHealth({ state: 'degraded', reason: 'workspace runtime is unavailable; local filesystem fallback is active' })
    }
  })

  new SwitchFileSystem(ctx, {
    local: localFs,
    localRoots: [join(homedir(), '.dsh'), join(homedir(), '.agents')],
    localRootExclusions: [anchorRootDir],
    deniedRoots: [vaultDirectory(), legacyVaultPath()],
    worldForAnchorPath: (path) => {
      const pool = seam()
      if (pool === undefined) {
        if (isPathUnderAnchor(anchorRootDir, path)) refuseUnownedAnchorPath(path)
        return undefined
      }
      if (pool.isReady()) markReady()
      return anchorWorldFor(pool, anchorRootDir, path)
    },
    worldFor: (cwd) => {
      const pool = seam()
      if (pool === undefined || !pool.isReady()) {
        setHealth({
          state: 'degraded',
          reason: pool === undefined ? 'workspace runtime is unavailable; local filesystem fallback is active' : 'workspace runtime failed or is still initializing; local filesystem fallback is active',
        })
        if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
          if (!warnedUnready) {
            warnedUnready = true
            console.warn('[dsh-hardssh] fs routing is not ready — local filesystem remains available, but access beneath the workspace anchor root is refused')
          }
          throw new Error('fs-ssh: workspace routing is unavailable while the workspace runtime is not ready (anchor path fails closed)')
        }
        return { backend: localFs, namespace: '' }
      }
      markReady()
      const world = pool.fsWorldFor(cwd, [anchorRootDir])
      if (world !== undefined) return world
      if (cwd !== undefined && isPathUnderAnchor(anchorRootDir, cwd)) {
        throw new Error(`fs-ssh: '${cwd}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`)
      }
      return { backend: localFs, namespace: '' }
    },
    worldForNamespace: (namespace) => {
      const pool = seam()
      if (pool === undefined) return undefined
      if (pool.isReady()) markReady()
      return pool.fsWorldForNamespace(namespace)
    },
    worldForWorkspace: (workspaceId) => {
      const pool = seam()
      if (pool === undefined || !pool.isReady()) return undefined
      return pool.fsWorldForWorkspace(workspaceId)
    },
  })
}
