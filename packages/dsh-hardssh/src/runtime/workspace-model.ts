/**
 * Persisted workspace record model (`~/.dsh/workspaces/index.v1.json`).
 *
 * Keeps the on-disk JSON schema stable across upgrades while staying free of
 * Cordis, SSH, and provider-framework ceremony.
 *
 * @module @tiphareth/dsh-hardssh/runtime/workspace-model
 */

/** Opaque workspace id (uuid or caller-assigned). */
export type WorkspaceId = string

/** A connection reference into a backend's credential/config store. */
export interface ConnectionRef {
  /** Backend-local stable id (e.g. the SSH host alias). */
  id: string
  /** Optional display alias kept for humans. */
  alias?: string
}

/** Identifies which backend owns a workspace and how to reach its config. */
export interface WorkspaceProviderRef {
  /** Backend kind: 'ssh' | 'local' | 'docker' | 'wsl' | … */
  id: string
  instanceId?: string
  connectionRef?: ConnectionRef
}

/** Where a workspace lives, interpreted by its backend. */
export interface WorkspaceLocation {
  /** Path kind: 'posix' | 'native' | 'uri' | … */
  kind: string
  /** Backend-specific root (e.g. /srv/repo). */
  root: string
  /** Backend-defined options; must be JSON-serializable. No secrets. */
  options?: Record<string, unknown>
}

/** How the workspace is anchored on the local host (the session-visible dir). */
export interface WorkspaceAnchor {
  /** Absolute local anchor directory path. */
  path: string
  mode: 'managed' | 'existing'
}

/** One persisted workspace record. */
export interface WorkspaceRecord {
  schemaVersion: number
  id: WorkspaceId
  title: string
  provider: WorkspaceProviderRef
  location: WorkspaceLocation
  anchor?: WorkspaceAnchor
  createdAt: string
  updatedAt: string
  labels?: Record<string, string>
  extensions?: Record<string, unknown>
}

/** Input accepted when creating a record; identity and timestamps are ledger-owned. */
export type WorkspaceCreateInput = Omit<WorkspaceRecord, 'id' | 'createdAt' | 'updatedAt'> & { id?: WorkspaceId }

/** Mutable record fields; identity, schema, and creation time remain immutable. */
export type WorkspaceUpdate = Partial<Pick<WorkspaceRecord, 'title' | 'provider' | 'location' | 'anchor' | 'labels' | 'extensions'>>
