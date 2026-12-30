/**
 * SSH-workspace DTO projection over the single persisted `WorkspaceLedger`.
 *
 * Routes, agent tools, and the host-delete guard depend on the narrow
 * `WorkspaceStoreView` interface so they never touch raw ledger internals.
 */

import { randomUUID } from 'node:crypto'
import { join, posix } from 'node:path'
import { defaultTitle, normalizeRemoteRoot as normalizeSshRemoteRoot } from '../ledger.ts'
import {
  isPathUnderAnchor,
  normalizeAnchorPath,
  safeRealpathSync,
  WORKSPACE_LEDGER_SCHEMA_VERSION,
  type WorkspaceLedger,
} from './workspace-ledger.ts'
import type { WorkspaceRecord } from './workspace-model.ts'
import type { SshWorkspaceRecord, WorkspaceEntry } from '../protocol.ts'

export type BackendErrorCode =
  | 'binary'
  | 'too-large'
  | 'conflict'
  | 'outside-root'
  | 'not-remote'
  | 'root-mismatch'
  | 'not-found'
  | 'forbidden'
  | 'invalid'
  | 'io'

export class BackendError extends Error {
  constructor(
    public readonly code: BackendErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'BackendError'
  }
}

export interface WorkspaceStoreView {
  list(): Promise<SshWorkspaceRecord[]>
  get(id: string): Promise<SshWorkspaceRecord | undefined>
  findByAnchor(path: string): Promise<SshWorkspaceRecord | undefined>
  findByAnchorSync(path: string): SshWorkspaceRecord | undefined
  create(input: { title: string; alias: string; remoteRoot: string }): Promise<SshWorkspaceRecord>
  rename(id: string, title: string): Promise<SshWorkspaceRecord | undefined>
  remove(id: string): Promise<boolean>
  rememberShellWorkspace(id: string, shellWorkspaceId: string): Promise<void>
  anchorsRoot(): string
}

function toSshWorkspaceDto(record: WorkspaceRecord): SshWorkspaceRecord {
  const alias = record.provider.connectionRef?.alias ?? record.provider.connectionRef?.id ?? ''
  const anchorPath = record.anchor?.path ?? ''
  return {
    id: record.id,
    title: record.title,
    alias,
    remoteRoot: record.location.root,
    anchorPath,
    createdAt: record.createdAt,
    ...(typeof record.extensions?.shellWorkspaceId === 'string'
      ? { shellWorkspaceId: record.extensions.shellWorkspaceId }
      : {}),
  }
}

/** POSIX prefix gate. Handles "/" without producing an empty root. */
export function isInside(root: string, abs: string): boolean {
  if (typeof root !== 'string' || root.includes('\0')) {
    throw new BackendError('invalid', 'remote root is invalid')
  }
  if (root.includes('\\') || !posix.isAbsolute(root)) {
    throw new BackendError('root-mismatch', `remote root must be an absolute POSIX path (got '${root}')`)
  }
  const normalizedRoot = normalizeSshRemoteRoot(root)
  const normalizedAbs = posix.normalize(abs)
  if (!posix.isAbsolute(normalizedAbs)) return false
  if (normalizedRoot === '/') return normalizedAbs.startsWith('/')
  return normalizedAbs === normalizedRoot || normalizedAbs.startsWith(`${normalizedRoot}/`)
}

/** Stable dir-first, case-insensitive ordering shared by every listing. */
export function sortWorkspaceEntries(entries: WorkspaceEntry[]): WorkspaceEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.type === 'dir'
    const bDir = b.type === 'dir'
    if (aDir !== bDir) return aDir ? -1 : 1
    const insensitive = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    return insensitive !== 0 ? insensitive : a.name.localeCompare(b.name)
  })
}

/** Map a BackendError to its stable HTTP status. */
export function backendErrorStatus(error: BackendError, ioStatus: 500 | 502): number {
  switch (error.code) {
    case 'outside-root':
    case 'root-mismatch':
    case 'forbidden':
      return 403
    case 'not-found':
      return 404
    case 'conflict':
      return 409
    case 'binary':
    case 'invalid':
      return 400
    case 'too-large':
      return 413
    case 'not-remote':
      return 503
    case 'io':
      return ioStatus
  }
}

/** Direct SSH workspace CRUD projection over the single `WorkspaceLedger`. */
export class GenericWorkspaceStore implements WorkspaceStoreView {
  constructor(
    private readonly ledger: WorkspaceLedger,
    private readonly ready: Promise<void>,
    private readonly anchorBase: string,
  ) {}

  async list(): Promise<SshWorkspaceRecord[]> {
    await this.ready
    return (await this.ledger.list())
      .filter(record => record.provider.id === 'ssh')
      .map(toSshWorkspaceDto)
  }

  async get(id: string): Promise<SshWorkspaceRecord | undefined> {
    await this.ready
    const record = await this.ledger.get(id)
    return record === undefined || record.provider.id !== 'ssh' ? undefined : toSshWorkspaceDto(record)
  }

  async findByAnchor(path: string): Promise<SshWorkspaceRecord | undefined> {
    await this.ready
    const record = await this.ledger.findByAnchor(path)
    return record === undefined || record.provider.id !== 'ssh' ? undefined : toSshWorkspaceDto(record)
  }

  findByAnchorSync(path: string): SshWorkspaceRecord | undefined {
    const canonical = safeRealpathSync(path)
    if (canonical === undefined) return undefined
    const anchors = this.ledger.snapshotSync().records
      .filter(record => record.provider.id === 'ssh' && record.anchor !== undefined)
      .map(record => ({ normalized: normalizeAnchorPath(record.anchor!.path), record }))
      .sort((a, b) => b.normalized.length - a.normalized.length)
    for (const { normalized, record } of anchors) {
      if (isPathUnderAnchor(normalized, canonical)) return toSshWorkspaceDto(record)
    }
    return undefined
  }

  async create(input: { title: string; alias: string; remoteRoot: string }): Promise<SshWorkspaceRecord> {
    await this.ready
    const root = normalizeSshRemoteRoot(input.remoteRoot)
    const id = randomUUID()
    const record = await this.ledger.create({
      schemaVersion: WORKSPACE_LEDGER_SCHEMA_VERSION,
      id,
      title: input.title.trim() === '' ? defaultTitle(root, input.alias) : input.title.trim(),
      provider: { id: 'ssh', connectionRef: { id: input.alias, alias: input.alias } },
      location: { kind: 'posix', root },
      anchor: { path: join(this.anchorBase, id), mode: 'managed' },
    })
    return toSshWorkspaceDto(record)
  }

  async rename(id: string, title: string): Promise<SshWorkspaceRecord | undefined> {
    await this.ready
    const existing = await this.ledger.get(id)
    if (existing === undefined || existing.provider.id !== 'ssh') return undefined
    const record = await this.ledger.update(id, { title: title.trim() })
    return record === undefined || record.provider.id !== 'ssh' ? undefined : toSshWorkspaceDto(record)
  }

  async rememberShellWorkspace(id: string, shellWorkspaceId: string): Promise<void> {
    await this.ready
    if (shellWorkspaceId === '') return
    const existing = await this.ledger.get(id)
    if (existing === undefined || existing.provider.id !== 'ssh') return
    if (existing.extensions?.shellWorkspaceId === shellWorkspaceId) return
    await this.ledger.update(id, {
      extensions: { ...(existing.extensions ?? {}), shellWorkspaceId },
    })
  }

  async remove(id: string): Promise<boolean> {
    await this.ready
    const existing = await this.ledger.get(id)
    if (existing === undefined || existing.provider.id !== 'ssh') return false
    return this.ledger.remove(id)
  }

  anchorsRoot(): string {
    return this.anchorBase
  }
}
