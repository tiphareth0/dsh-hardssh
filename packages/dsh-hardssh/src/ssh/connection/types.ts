/** Shared connection-layer option, retry, and auth types. */

import type { HostKeyPolicy, KnownHostsStore } from '../known-hosts.ts'
import type { SshHostEntry } from '../protocol.ts'

export interface SshInvalidateOptions {
  /**
   * Also invalidate hosts whose ProxyJump chain depends, directly or
   * transitively, on the changed alias.
   */
  includeDependents?: boolean

  /**
   * drain: reject/reconnect subsequent acquisitions, allow existing leases
   * to complete before closing their transport.
   * force: close the current transport immediately.
   */
  mode?: 'drain' | 'force'
}

/** Default engine knobs. */
export interface EngineOptions {
  /** Close a connection after this many idle milliseconds. `0` (default) keeps it open. */
  idleTimeoutMs?: number
  /** SSH handshake timeout (ms). First connections to a far host can exceed the old 15s. */
  connectTimeoutMs?: number
  /** Connectivity-probe (`true`) budget for the connection gate and `/test` (ms). */
  probeTimeoutMs?: number
  /** Keepalive ping interval (ms). */
  keepaliveIntervalMs?: number
  /** Cap on captured stdout/stderr bytes per exec. */
  maxOutputBytes?: number
  /** Default exec timeout (ms). */
  defaultExecTimeoutMs?: number
  /** Default cluster concurrency. */
  defaultMaxWorkers?: number
  /** SFTP concurrent channel count for transfers. */
  sftpConcurrency?: number
  /** Deadline for opening an SFTP subsystem channel. */
  sftpOpenTimeoutMs?: number
  /** Per-request SFTP callback deadline. */
  sftpOperationTimeoutMs?: number
  /** Whole-file read/write stream inactivity deadline. */
  sftpReadTimeoutMs?: number
  /** Maximum bytes buffered by readFile before it aborts. */
  maxReadFileBytes?: number
  /** Upload/download inactivity deadline, reset by progress. */
  sftpTransferIdleTimeoutMs?: number
  /** Absolute budget for one recursive rm traversal. */
  sftpRecursiveRmTimeoutMs?: number
  /** Optional server-host-key algorithm whitelist (e.g. ['ssh-ed25519']). */
  hostKeyAlgorithms?: string[]
}

/** Fully resolved engine options after defaults are applied. */
export type ResolvedEngineOptions =
  Required<Omit<EngineOptions, 'hostKeyAlgorithms'>> & Pick<EngineOptions, 'hostKeyAlgorithms'>

/** The resolved-auth shape passed into connect config building (vault-aware). */
export interface ResolvedAuthDeps {
  kind: SshHostEntry['auth']['kind']
  keyPath?: string
  password?: string
  passphrase?: string
}

/** Optional engine dependencies for host-key TOFU and secret resolution. */
export interface EngineDeps {
  /** Known-hosts trust store; when set, connections require a trusted host key. */
  knownHosts?: KnownHostsStore
  /** Fingerprint check policy (defaults to a HostKeyPolicy over knownHosts). */
  hostKeyPolicy?: HostKeyPolicy
  /** Secret resolution for one entry. Absent: read inline from the entry. */
  resolveSecrets?: (entry: SshHostEntry) => Promise<ResolvedAuthDeps>
  /** Final output/error redactor (typically the unlocked credential vault). */
  redactOutput?: (text: string) => string
}

/**
 * How much an operation may be retried:
 * - never: one acquisition + one operation attempt.
 * - connect-only: connection acquisition may be retried, but once the
 *   operation function starts it is invoked at most once (default).
 * - idempotent: the operation may also be retried until it calls
 *   markCommitted() (i.e. while the exec channel is still opening).
 */
export type RetryPolicy = 'never' | 'connect-only' | 'idempotent'

/** Options for a one-shot remote command. */
export interface ExecOptions {
  timeoutMs?: number
  retry?: RetryPolicy
  signal?: AbortSignal
}

/** Internal options for withClient(). */
export interface WithClientOptions {
  /** Total acquire+operation attempt budget (default 3, capped at 1 for 'never'). */
  attempts?: number
  retryPolicy?: RetryPolicy
  signal?: AbortSignal
}

/** Lets an operation declare the point after which replay is unsafe. */
export interface OperationControl {
  markCommitted(): void
  /**
   * The caller's abort signal for THIS operation (undefined = not cancellable).
   * Operations that cancel their own request listen here.
   */
  readonly signal?: AbortSignal
}
