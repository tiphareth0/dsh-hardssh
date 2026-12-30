/**
 * Bound-workspace operations for the `remote_*` agent tools (`remote_ls`,
 * `remote_search`), backed directly by the shared `WorkspaceWorldPool`.
 */

import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { isInside, type WorkspaceStoreView } from './runtime/workspace-projection.ts'
import type { WorkspaceWorldPool } from './runtime/world-pool.ts'
import type { RemoteSearchService } from './remote-search.ts'
import type { SshWorkspaceRecord, WorkspaceEntry } from './protocol.ts'

export interface ToolSearchHits {
  hits: string[]
  truncated: boolean
}

export interface ToolGrepLines {
  lines: string[]
  truncated: boolean
}

export interface WorkspaceToolOps {
  listDir(abs: string): Promise<WorkspaceEntry[]>
  glob(pattern: string): Promise<ToolSearchHits>
  grep(pattern: string, options?: { syntax?: 'fixed' | 'regex' }): Promise<ToolGrepLines>
}

export interface BoundToolOps {
  record: SshWorkspaceRecord
  ops: WorkspaceToolOps
}

export type ToolOpsResolver = (cwd: string | undefined) => Promise<BoundToolOps | null>

function relOf(root: string, abs: string): string {
  const normalized = root.endsWith('/') ? root : `${root}/`
  if (abs === root) return ''
  if (!abs.startsWith(normalized)) throw new Error(`path '${abs}' is outside remote root '${root}'`)
  return abs.slice(normalized.length)
}

function toEntry(name: string, type: 'directory' | 'file' | 'other'): WorkspaceEntry {
  return { name, type: type === 'directory' ? 'dir' : type, size: 0, mtimeMs: 0 }
}

function buildToolOps(
  alias: string,
  root: string,
  fs: FileSystem,
  search: RemoteSearchService,
): WorkspaceToolOps {
  return {
    async listDir(abs) {
      if (!isInside(root, abs)) throw new Error(`path '${abs}' is outside remote root '${root}'`)
      const target = await fs.resolve(relOf(root, abs) === '' ? '.' : relOf(root, abs))
      const info = await fs.stat(target)
      if (info === undefined) throw new Error(`remote_ls: '${abs}' not found`)
      if (info.type !== 'directory') throw new Error(`remote_ls: '${abs}' is not a directory`)
      const entries = await fs.listDir(target)
      return entries.map(entry => toEntry(entry.name, entry.type))
    },
    async glob(pattern) {
      const result = await search.glob({ alias, root }, pattern)
      return { hits: result.hits, truncated: result.truncated }
    },
    async grep(pattern, options) {
      const result = await search.grep({ alias, root }, pattern, options)
      return { lines: result.lines, truncated: result.truncated }
    },
  }
}

/** Resolve the calling session cwd to its cached SSH fs + search ops. */
export function capabilityToolOpsResolver(store: WorkspaceStoreView, pool: WorkspaceWorldPool): ToolOpsResolver {
  return async (cwd) => {
    if (cwd === undefined || cwd === '') return null
    const record = await store.findByAnchor(cwd)
    if (record === undefined) return null
    const ledgerRecord = pool.recordByIdSync(record.id) ?? await pool.ledger.get(record.id)
    if (ledgerRecord === undefined) {
      throw new Error(`remote workspace '${record.id}' is missing from the ledger`)
    }
    const world = pool.sshWorldForRecord(ledgerRecord)
    if (world === undefined) {
      throw new Error(`remote workspace '${record.id}' is not an active SSH workspace`)
    }
    return {
      record,
      ops: buildToolOps(world.alias, world.remoteRoot, world.fs, world.search),
    }
  }
}
