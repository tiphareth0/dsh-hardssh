/**
 * SSH connection coordinator. Owns pooled connections, session-scoped
 * secrets, and connection-state events; authentication, dialing, retry/exec
 * orchestration, and cluster/probe logic live in focused sibling modules.
 */

import type { Client } from 'ssh2'
import { ConnectionPool, type SshConnectionService } from './pool.ts'
import { HostKeyPolicy } from '../known-hosts.ts'
import type { SshHostEntry, SshHostSummary } from '../protocol.ts'
import type { ClusterResult, TestResult } from '../protocol.ts'
import type { HostStoreView } from '../../core.ts'
import {
  resolveEntryAuth as resolveAuth,
} from './auth.ts'
import { connectChain as dialChain, type DialContext } from './dial.ts'
import {
  classifyClusterFailure,
  clusterHosts,
  isNotConnectedError,
  redactText,
  testHost,
  withClientOperation,
} from './exec.ts'
import type {
  EngineDeps,
  EngineOptions,
  ExecOptions,
  ResolvedEngineOptions,
  WithClientOptions,
  OperationControl,
} from './types.ts'
export {
  buildConnectConfig,
  DEFAULT_PRIVATE_KEY_NAMES,
  defaultPrivateKeyPath,
  isAuthDenied,
  NeedsPasswordError,
  resolveEntryAuth,
  shouldForgetSessionSecret,
  sshAgentConfig,
} from './auth.ts'
export { isNotConnectedError } from './exec.ts'
export type {
  EngineDeps,
  EngineOptions,
  ExecOptions,
  OperationControl,
  ResolvedAuthDeps,
  RetryPolicy,
  SshInvalidateOptions,
  WithClientOptions,
} from './types.ts'
export type { HostKeyOutcome } from './auth.ts'

export const DEFAULTS: ResolvedEngineOptions = {
  idleTimeoutMs: 0,
  connectTimeoutMs: 30_000,
  probeTimeoutMs: 20_000,
  keepaliveIntervalMs: 15_000,
  maxOutputBytes: 2 * 1024 * 1024,
  defaultExecTimeoutMs: 60_000,
  defaultMaxWorkers: 8,
  sftpConcurrency: 8,
  sftpOpenTimeoutMs: 30_000,
  sftpOperationTimeoutMs: 15_000,
  sftpReadTimeoutMs: 60_000,
  maxReadFileBytes: 32 * 1024 * 1024,
  sftpTransferIdleTimeoutMs: 60_000,
  sftpRecursiveRmTimeoutMs: 60_000,
  hostKeyAlgorithms: undefined,
}

/**
 * Half-open channels tolerated on one pooled transport before it is retired.
 * Deliberately below OpenSSH's default MaxSessions (10).
 */
export const MAX_LEAKED_CHANNELS = 4

/**
 * Host-side hooks the connection manager needs but must not own. Injected by
 * the facade so every resource keeps exactly one dispose point.
 */
export interface ConnectionManagerAccess {
  /** A pooled client is being torn down — drop its cached SFTP channel. */
  onClientDisposed?(client: Client, error: Error): void
  /** Vault-aware output guard applied before session-secret masking. */
  redactOutput?(text: string): string
  /**
   * The one-command runner (the facade's `exec`). Injected rather than
   * reimplemented here so cluster() fans out through the same method surface.
   */
  executor?: (alias: string, command: string, options?: ExecOptions) => Promise<import('../protocol.ts').ExecResult>
}

/**
 * Owns pooled SSH connections and layered session secrets/redaction/state.
 * Authentication lives in auth.ts, dialing in dial.ts, and retry/exec
 * orchestration in exec.ts.
 */
export class ConnectionManager {
  private readonly store: HostStoreView
  private readonly opts: ResolvedEngineOptions
  private readonly access: ConnectionManagerAccess
  private readonly executor: NonNullable<ConnectionManagerAccess['executor']>
  private readonly connectionPool: SshConnectionService
  private readonly deps: EngineDeps
  private readonly hostKeyPolicy: HostKeyPolicy | undefined
  /**
   * Session-scoped secrets (secretStorage='none'), keyed by alias. Never
   * persisted; cleared on dispose or explicit invalidation.
   */
  private readonly sessionPasswords = new Map<string, { password?: string; passphrase?: string }>()
  /**
   * alias → every secret value registered for it in this process, including
   * replaced values, so old connections still redact them.
   */
  private readonly secretHistory = new Map<string, Set<string>>()
  private readonly sensitiveOutputs = new Set<string>()
  /** Per-alias count of channels that never acknowledged close after a timeout. */
  private readonly leakedChannels = new Map<string, number>()
  private readonly connectionStateListeners = new Set<(alias: string, state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected') => void>()

  constructor(
    store: HostStoreView,
    options?: EngineOptions,
    deps?: EngineDeps,
    access: ConnectionManagerAccess = {},
  ) {
    this.store = store
    this.opts = { ...DEFAULTS, ...options }
    this.access = access
    this.executor = access.executor ?? (async () => { throw new Error('SSH executor is not wired') })
    this.deps = deps ?? {}
    this.hostKeyPolicy = this.deps.hostKeyPolicy
      ?? (this.deps.knownHosts !== undefined ? new HostKeyPolicy(this.deps.knownHosts) : undefined)
    this.connectionPool = new ConnectionPool({
      idleTimeoutMs: this.opts.idleTimeoutMs,
      connect: async (alias, signal) => {
        const entry = this.store.find(alias)
        if (entry === undefined) throw new Error(`alias '${alias}' not found — add it first`)
        try {
          return await this.dialChainEntry(entry, signal)
        } catch (error) {
          this.emitConnectionState(alias, 'disconnected')
          throw error
        }
      },
      onConnected: (alias) => { this.emitConnectionState(alias, 'connected') },
      onDispose: (client) => {
        this.access.onClientDisposed?.(
          client,
          new Error('SSH connection disposed while SFTP was active'),
        )
      },
      // A session password is only dead after an EXPLICIT invalidation
      // (host edited/deleted, user disconnect). A transport that merely died
      // keeps the secret, or wake-up would re-prompt on every hiccup.
      onRetire: (alias, reason) => {
        if (reason === 'invalidate') this.forgetSessionPassword(alias)
        this.emitConnectionState(alias, reason === 'closed' ? 'reconnecting' : 'disconnected')
      },
    })
  }

  /** Validate the engine knobs once, so all components share one source. */
  static resolveOptions(options?: EngineOptions): ResolvedEngineOptions {
    const resolved = { ...DEFAULTS, ...options }
    for (const [name, value] of Object.entries({
      sftpOpenTimeoutMs: resolved.sftpOpenTimeoutMs,
      sftpOperationTimeoutMs: resolved.sftpOperationTimeoutMs,
      sftpReadTimeoutMs: resolved.sftpReadTimeoutMs,
      sftpTransferIdleTimeoutMs: resolved.sftpTransferIdleTimeoutMs,
      sftpRecursiveRmTimeoutMs: resolved.sftpRecursiveRmTimeoutMs,
    })) {
      if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
        throw new Error(`${name} must be a positive representable timer duration`)
      }
    }
    if (!Number.isSafeInteger(resolved.maxReadFileBytes) || resolved.maxReadFileBytes <= 0) {
      throw new Error('maxReadFileBytes must be a positive safe integer')
    }
    return resolved
  }

  /** Aliases with a live pooled transport right now. */
  connectedAliases(): string[] {
    return this.connectionPool.liveAliases()
  }

  /** Subscribe to connection lifecycle state changes (`alias`, `state`). */
  onConnectionState(listener: (alias: string, state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected') => void): () => void {
    this.connectionStateListeners.add(listener)
    return () => { this.connectionStateListeners.delete(listener) }
  }

  private emitConnectionState(alias: string, state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected'): void {
    for (const listener of [...this.connectionStateListeners]) {
      try { listener(alias, state) } catch { /* listener isolation */ }
    }
  }

  /** Record one channel that never acknowledged its close after a hard timeout. */
  noteLeakedChannel(alias: string): boolean {
    const next = (this.leakedChannels.get(alias) ?? 0) + 1
    this.leakedChannels.set(alias, next)
    if (next < MAX_LEAKED_CHANNELS) return false
    console.warn(`[dsh-hardssh] SSH connection '${alias}' left ${next} channels unacknowledged after timeouts; draining the pooled transport to protect the server session budget`)
    this.leakedChannels.delete(alias)
    this.invalidate(alias, { mode: 'drain' })
    return true
  }

  /** A timed-out channel finally acknowledged its close: un-count it. */
  noteChannelClosed(alias: string): void {
    const current = this.leakedChannels.get(alias)
    if (current === undefined) return
    if (current <= 1) this.leakedChannels.delete(alias)
    else this.leakedChannels.set(alias, current - 1)
  }

  /** Pooled connections owned by this manager. */
  get connections(): SshConnectionService {
    return this.connectionPool
  }

  /** The validated engine knobs. */
  get resolvedOptions(): ResolvedEngineOptions {
    return this.opts
  }

  // ---------------------------------------------------------- session secrets

  /** Provide a secret for `alias` for THIS session only (never persisted). */
  setSessionPassword(alias: string, secret: { password?: string; passphrase?: string }): void {
    this.sessionPasswords.set(alias, secret)
    // Keep every value registered for this alias: a replaced password may
    // still be echoed by the connection opened with it.
    const history = this.secretHistory.get(alias) ?? new Set<string>()
    for (const value of [secret.password, secret.passphrase]) {
      if (value !== undefined && value !== '') history.add(value)
    }
    this.secretHistory.set(alias, history)
    this.rebuildSensitiveOutputs()
  }

  /** Read the session secret for one alias (undefined = not provided yet). */
  getSessionPassword(alias: string): { password?: string; passphrase?: string } | undefined {
    return this.sessionPasswords.get(alias)
  }

  /** Drop ONE alias's session secret. */
  forgetSessionPassword(alias: string): void {
    const hadSecret = this.sessionPasswords.delete(alias)
    const hadHistory = this.secretHistory.delete(alias)
    if (hadSecret || hadHistory) this.rebuildSensitiveOutputs()
  }

  /** Drop every session secret (e.g. on secretStorage change / lock). */
  clearSessionSecrets(): void {
    this.sessionPasswords.clear()
    this.secretHistory.clear()
    this.rebuildSensitiveOutputs()
  }

  private rebuildSensitiveOutputs(): void {
    this.sensitiveOutputs.clear()
    for (const history of this.secretHistory.values()) {
      for (const value of history) this.sensitiveOutputs.add(value)
    }
  }

  /** Redact credentials known to this session and the optional vault guard. */
  redact(text: string): string {
    return redactText(text, this.sensitiveOutputs, this.access.redactOutput ?? this.deps.redactOutput)
  }

  /** Secret-free host list (filtered by the optional query). */
  list(query?: string): SshHostSummary[] {
    const needle = query?.trim().toLowerCase()
    return this.store.list()
      .filter(entry => needle === undefined || needle === ''
        || entry.alias.toLowerCase().includes(needle)
        || (entry.description ?? '').toLowerCase().includes(needle)
        || entry.host.toLowerCase().includes(needle)
        || entry.tags.some(tag => tag.toLowerCase().includes(needle)))
      .map(entry => this.store.summarize(entry))
  }

  /** One host summary by alias. */
  find(alias: string): SshHostSummary | undefined {
    const entry = this.store.find(alias)
    return entry === undefined ? undefined : this.store.summarize(entry)
  }

  /** Full host entry by alias (host-side only; includes env-init config). */
  findEntry(alias: string): SshHostEntry | undefined {
    return this.store.find(alias)
  }

  /**
   * Retire the pooled connection for one alias. With includeDependents the
   * transitive reverse ProxyJump closure of `alias` is invalidated too.
   */
  invalidate(alias: string, options: import('./types.ts').SshInvalidateOptions = {}): void {
    const aliases = new Set<string>([alias])
    if (options.includeDependents === true) {
      const entries = this.store.list()
      let changed = true
      while (changed) {
        changed = false
        for (const entry of entries) {
          if (aliases.has(entry.alias)) continue
          if (!entry.proxyJump.some(hopAlias => aliases.has(hopAlias))) continue
          aliases.add(entry.alias)
          changed = true
        }
      }
    }
    for (const targetAlias of aliases) {
      this.connectionPool.invalidate(targetAlias, {
        includeDependents: false,
        mode: options.mode,
      })
    }
  }

  /** Run `fn` with a live client under the retry/replay policy in exec.ts. */
  withClient<T>(
    alias: string,
    fn: (client: Client, control: OperationControl) => Promise<T>,
    options: WithClientOptions = {},
  ): Promise<T> {
    return withClientOperation(this.connectionPool, alias, fn, options)
  }

  /** Resolve an entry's authentication (session secret → vault → inline). */
  resolveEntryAuth(entry: SshHostEntry): Promise<import('./types.ts').ResolvedAuthDeps | undefined> {
    return resolveAuth(entry, this.sessionPasswords, this.deps)
  }

  private dialContext(): DialContext {
    return {
      store: this.store,
      opts: this.opts,
      deps: this.deps,
      hostKeyPolicy: this.hostKeyPolicy,
      sessionPasswords: this.sessionPasswords,
      forgetSessionPassword: (alias) => { this.forgetSessionPassword(alias) },
    }
  }

  private dialChainEntry(entry: SshHostEntry, signal?: AbortSignal): Promise<{ client: Client; hops: Client[] }> {
    return dialChain(this.dialContext(), entry, signal)
  }

  /** Build one full jump chain for an entry. */
  connectChain(entry: SshHostEntry, signal?: AbortSignal): Promise<{ client: Client; hops: Client[] }> {
    return this.dialChainEntry(entry, signal)
  }

  /** Run one command against many hosts concurrently. */
  cluster(options: {
    command: string
    aliases?: string[]
    environment?: string
    tags?: string[]
    timeoutMs?: number
    maxWorkers?: number
    signal?: AbortSignal
  }): Promise<ClusterResult[]> {
    return clusterHosts({
      store: this.store,
      opts: this.opts,
      executor: this.executor,
      redact: text => this.redact(text),
    }, options)
  }

  /** Classify one per-host cluster failure. */
  clusterFailure(alias: string, error: unknown): ClusterResult {
    return classifyClusterFailure(alias, error, text => this.redact(text))
  }

  /** Probe connectivity: connect, run `true`, close. */
  test(alias: string, signal?: AbortSignal): Promise<TestResult> {
    return testHost({
      opts: this.opts,
      executor: this.executor,
      redact: text => this.redact(text),
    }, alias, signal)
  }

  /** Close every pooled connection and wipe the in-memory secret table. */
  disposeSensitive(): void {
    this.connectionPool.invalidateAll()
    this.clearSessionSecrets()
  }
}
