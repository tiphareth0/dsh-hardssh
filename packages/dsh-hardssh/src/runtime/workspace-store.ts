/**
 * Persistent workspace-entry store (M2.3). Reads/writes the existing
 * `~/.dsh/workspaces/index.v1.json` ledger schema through WorkspaceLedger, so
 * existing user data remains compatible while consumers get the simpler
 * WorkspaceEntry shape.
 *
 * @module dsh-hardssh/runtime/workspace-store
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceLedger, type LedgerChange } from './workspace-ledger.ts'
import type { WorkspaceCreateInput, WorkspaceRecord } from './workspace-model.ts'
import { isPathUnderAnchor, normalizeAnchorPath } from '../shared/path-utils.ts'
import type { WorkspaceEntry } from './types.ts'

export interface WorkspaceStoreCreateInput {
  id?: string
  title: string
  backendKind: string
  anchorPath: string
  remoteRoot: string
  config?: Record<string, unknown>
}

export interface WorkspaceStoreUpdate {
  title?: string
  anchorPath?: string
  remoteRoot?: string
  config?: Record<string, unknown>
}

/** Convert the persisted generic record into the public WorkspaceEntry shape. */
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

function toCreateRecord(input: WorkspaceStoreCreateInput): WorkspaceCreateInput {
  const alias = typeof input.config?.alias === 'string' ? input.config.alias : undefined
  return {
    ...(input.id === undefined ? {} : { id: input.id }),
    schemaVersion: 1,
    title: input.title,
    provider: {
      id: input.backendKind,
      ...(alias === undefined ? {} : { connectionRef: { id: alias, alias } }),
    },
    location: {
      kind: input.backendKind === 'local' ? 'native' : 'posix',
      root: input.remoteRoot,
      ...(input.config === undefined ? {} : { options: { ...input.config } }),
    },
    anchor: { path: input.anchorPath, mode: 'managed' },
  }
}

/** Ledger-backed WorkspaceEntry store with atomic write/recovery from the legacy base. */
export class WorkspaceStore {
  private readonly ledger: WorkspaceLedger

  constructor(
    path: string = join(homedir(), '.dsh', 'workspaces', 'index.v1.json'),
    anchorRoot: string = join(homedir(), '.dsh', 'workspaces', 'anchors'),
  ) {
    this.ledger = new WorkspaceLedger(path, anchorRoot)
  }

  /** Load the ledger eagerly (optional; list/get load lazily). */
  async load(): Promise<void> {
    await this.ledger.load()
  }

  async list(): Promise<WorkspaceEntry[]> {
    return (await this.ledger.list()).map(toWorkspaceEntry)
  }

  async get(id: string): Promise<WorkspaceEntry | undefined> {
    const record = await this.ledger.get(id)
    return record === undefined ? undefined : toWorkspaceEntry(record)
  }

  /** Synchronous longest-anchor match for routing hot paths. */
  matchAnchor(path: string): WorkspaceEntry | undefined {
    const snapshot = this.ledger.snapshotSync()
    let best: WorkspaceRecord | undefined
    for (const record of snapshot.records) {
      if (record.anchor === undefined) continue
      if (!isPathUnderAnchor(record.anchor.path, path)) continue
      if (best?.anchor === undefined || normalizeAnchorPath(record.anchor.path).length > normalizeAnchorPath(best.anchor.path).length) {
        best = record
      }
    }
    return best === undefined ? undefined : toWorkspaceEntry(best)
  }

  async create(input: WorkspaceStoreCreateInput): Promise<WorkspaceEntry> {
    return toWorkspaceEntry(await this.ledger.create(toCreateRecord(input)))
  }

  async update(id: string, patch: WorkspaceStoreUpdate): Promise<WorkspaceEntry | undefined> {
    const recordPatch: Record<string, unknown> = {}
    if (patch.title !== undefined) recordPatch.title = patch.title
    if (patch.anchorPath !== undefined) recordPatch.anchor = { path: patch.anchorPath, mode: 'managed' }
    if (patch.remoteRoot !== undefined) recordPatch.location = { kind: 'posix', root: patch.remoteRoot }
    if (patch.config !== undefined) recordPatch.extensions = { ...patch.config }
    const updated = await this.ledger.update(id, recordPatch as never)
    return updated === undefined ? undefined : toWorkspaceEntry(updated)
  }

  async remove(id: string): Promise<boolean> {
    return await this.ledger.remove(id)
  }

  /** Subscribe to committed entry changes. */
  subscribe(listener: (entry: WorkspaceEntry) => void): () => void {
    return this.ledger.subscribe((change: LedgerChange) => {
      if (change.type === 'replaced') {
        for (const record of change.records) listener(toWorkspaceEntry(record))
      } else {
        listener(toWorkspaceEntry(change.record))
      }
    })
  }
}
