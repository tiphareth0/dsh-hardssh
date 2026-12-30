/**
 * Plane 1 bridge: mounts HardSSH hosts into the official `ctx.execHosts`
 * registry (DSH 0.4.0-rc.2) and routes sessions created under HardSSH anchors to
 * `ctx.execHostPolicy` when a compatible Node.js daemon is available.
 *
 * Design constraints:
 * - `@deepseek-ai/dsh-exec-host` / `dsh-exec-host-policy` / `dsh-client-ui-exec-host`
 *   are NEVER hard-injected or statically imported as values. `execHosts` is
 *   reached through `ctx.inject(['execHosts'], ...)`; the policy service and
 *   `execHostOption` are read through `ctx.get(...)` with structural types.
 * - Every optional integration is fail-open: any failure leaves the session on
 *   Plane 2 (`SwitchFileSystem` + `SwitchSubprocessRuntime`) and never throws out
 *   of a session-creation hook.
 * - Only anchors owned by the HardSSH workspace ledger are routed; anchors of
 *   `dsh-client-ui-exec-host` are never touched.
 *
 * @module dsh-hardssh/exec-host-bridge
 */

import { createHash } from 'node:crypto'
import { isPathUnderAnchor, normalizeAnchorPath } from '../shared/path-utils.ts'
import {
  loadExecHostDaemon,
  parseDaemonBanner,
  type DaemonLoadResult,
  type LoadedExecHostDaemon,
} from './daemon-loader.ts'
import {
  createExecHostTransport,
  ExecHostBridgeError,
  isExecHostNodeNotFoundError,
  type ExecHostBridgeTransport,
  type ExecHostProgressLike,
  type ExecHostSshEngine,
  type ExecHostTransportOptions,
  type NodeCapability,
} from './transport.ts'

/** Stable handle prefix for HardSSH-registered execution hosts. */
export const EXEC_HOST_HANDLE_PREFIX = 'hardssh-'
/** Health feature name (the lead may extend `HardsshHealthFeature` to include it). */
export const EXEC_HOST_BRIDGE_HEALTH_FEATURE = 'execHostBridge'
/** Remote cache directory relative to the remote home. */
export const EXEC_HOST_REMOTE_CACHE_DIR = '.cache/dsh-hardssh'

export type ExecHostBridgeMode = 'auto' | 'off'

export interface ExecHostBridgeConfig {
  execHostBridge?: ExecHostBridgeMode | boolean | string
}

export interface ExecHostBridgeLogger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
  debug?(message: string): void
}

export interface ExecHostBridgeHealthValue {
  state: 'ready' | 'degraded' | 'failed'
  reason?: string
}

export interface ExecHostBridgeHealthRegistry {
  set(feature: string, value: ExecHostBridgeHealthValue): void
}

export type ExecHostBridgeHealthTarget =
  | ExecHostBridgeHealthRegistry
  | ((value: ExecHostBridgeHealthValue) => void)

export interface ExecHostBridgeHostEntry {
  alias: string
  displayName?: string
  label?: string
  description?: string
}

export interface ExecHostBridgeHostsView {
  list(): ExecHostBridgeHostEntry[]
}

/** Workspace record as exposed by the SSH store view (and generic records). */
export interface ExecHostBridgeWorkspaceBinding {
  id?: string
  title?: string
  alias: string
  remoteRoot: string
  anchorPath?: string
}

export interface ExecHostBridgeWorkspacesView {
  findByAnchorSync?(path: string): unknown
  findByAnchor?(path: string): Promise<unknown> | unknown
  list?(): Promise<unknown[]> | unknown[]
  anchorsRoot?(): string
}

export interface ExecHostPolicyLike {
  setAllowedHosts(session: unknown, hosts: unknown[]): unknown
  setCurrentHost(agent: unknown, host: unknown, signal?: AbortSignal): unknown
  allowedHosts?(session: unknown): unknown
}

export interface ExecHostsRegistryLike {
  handle(value: string): unknown
  register(info: { handle: unknown; displayName: string }, transport: unknown): unknown
  list?(): unknown
  get?(handle: unknown): unknown
}

export interface ExecHostBridgeCreateTransportArgs {
  alias: string
  handle: string
  daemon: LoadedExecHostDaemon
  engine?: ExecHostSshEngine
  onNodeCapability: (alias: string, capability: NodeCapability, error?: ExecHostBridgeError) => void
}

export interface ExecHostBridgeDeps {
  /** Shared SSH engine (connection pool, SFTP, exec). */
  engine?: ExecHostSshEngine
  /** Host source (e.g. `HostStore`/`SecureHostStore` with `.list()`). */
  hosts?: ExecHostBridgeHostsView
  /** HardSSH workspace record source (e.g. `WorkspaceStoreView`). */
  workspaces?: ExecHostBridgeWorkspacesView
  /** Health registry or a sink callback. */
  health?: ExecHostBridgeHealthTarget
  logger?: ExecHostBridgeLogger
  /** Preloaded daemon result, raw `{ source }`, or a loader. */
  daemon?: DaemonLoadResult | { source: string; digest?: string; node?: string; available?: boolean; [key: string]: unknown } | (() => DaemonLoadResult | Promise<DaemonLoadResult>)
  /** Custom daemon loader (defaults to `loadExecHostDaemon`). */
  loadDaemon?: () => DaemonLoadResult | Promise<DaemonLoadResult>
  /** Custom transport factory (tests / alternate SSH providers). */
  createTransport?: (args: ExecHostBridgeCreateTransportArgs) => ExecHostBridgeTransport | undefined
  /** Options forwarded to the built-in transport. */
  transportOptions?: Partial<Omit<ExecHostTransportOptions, 'engine' | 'alias' | 'daemon' | 'onNodeCapability'>>
  /** Routing-time Node probe override; receives the loaded daemon and signal. */
  probeNode?: (alias: string, daemon: LoadedExecHostDaemon, signal?: AbortSignal) => unknown
  /** Whether to call a transport's `probe()` before binding a session (default true). */
  probeOnSession?: boolean
  /** Force conflict detection result (tests); otherwise `ctx.get('execHostOption')`. */
  conflict?: boolean
  /** Register the `agent/created` hook yourself (tests). */
  registerSessionHook?: (handler: (payload: unknown) => void) => (() => void) | void
  /** Observe successful Plane 1 bindings. */
  onSessionRouted?: (info: ExecHostSessionRoutedInfo) => void
  /** Observe every status change. */
  onStatusChange?: (status: ExecHostBridgeStatus) => void
}

export interface ExecHostSessionRoutedInfo {
  alias: string
  handle: string
  remoteRoot: string
  cwd: string
  agent: unknown
  session: unknown
}

export interface ExecHostBridgeHostStatus {
  alias: string
  handle: string
  displayName: string
  capability: NodeCapability
}

export type ExecHostBridgeState = 'off' | 'starting' | 'ready' | 'degraded' | 'failed'

export interface ExecHostBridgeDaemonStatus {
  available: boolean
  reason?: string
  digest?: string
  node?: string
  version?: string
  path?: string
}

export interface ExecHostBridgeStatus {
  enabled: boolean
  available: boolean
  state: ExecHostBridgeState
  reason?: string
  conflict: boolean
  registered: string[]
  hosts: Record<string, ExecHostBridgeHostStatus>
  nodeCapability: Record<string, NodeCapability>
  sessionRouting: boolean
  daemon: ExecHostBridgeDaemonStatus
}

export type ExecHostSessionRoutingReason =
  | 'disabled'
  | 'daemon-unavailable'
  | 'exec-hosts-unavailable'
  | 'no-session'
  | 'no-agent'
  | 'child-session'
  | 'seeded-session'
  | 'no-cwd'
  | 'not-hardssh-anchor'
  | 'host-not-registered'
  | 'node-unsupported'
  | 'node-unknown'
  | 'policy-unavailable'
  | 'probe-failed'
  | 'binding-failed'
  | 'error'

export type ExecHostSessionRoutingDecision =
  | { routed: true; alias: string; handle: string; remoteRoot: string; cwd: string }
  | { routed: false; reason: ExecHostSessionRoutingReason; alias?: string; error?: string }

export interface ExecHostBridgeHandle {
  readonly status: ExecHostBridgeStatus
  getStatus(): ExecHostBridgeStatus
  /** Resolves when daemon resolution and the first injection attempt finished. */
  ready: Promise<void>
  /** Re-read the host list (register new hosts / unregister removed ones). */
  sync(): void
  /** Programmatic session-routing entry point (same logic as `agent/created`). */
  routeAgentCreated(payload: unknown): Promise<ExecHostSessionRoutingDecision>
  /** Forget cached Node capability (optionally for one alias) and re-sync hosts. */
  invalidate(alias?: string): void
  dispose(): void
}

/** Session information extracted defensively from an `agent/created` payload. */
export interface ExecHostAgentSessionInfo {
  agent: unknown
  session: unknown
  cwd?: string
  parentSession?: unknown
  isSeeded?: unknown
  signal?: AbortSignal
}

interface BridgeContextLike {
  get?(name: string): unknown
  inject?(names: string[], callback: (scoped: BridgeContextLike) => (() => void) | void): { dispose?: () => unknown } | void
  on?(event: string, listener: (payload: unknown) => unknown): unknown
  off?(event: string, listener: (payload: unknown) => unknown): void
  logger?: ExecHostBridgeLogger
  [key: string]: unknown
}

interface RegisteredHost {
  alias: string
  handle: string
  handleId: string
  displayName: string
  transport: ExecHostBridgeTransport
  dispose: () => void
  capability: NodeCapability
}

const NOOP = (): void => {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function errorCode(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

/** Normalize the bridge config: only explicit `'off'` / `false` disables. */
export function isExecHostBridgeOff(config?: ExecHostBridgeConfig | null): boolean {
  if (!isRecord(config)) return false
  return config.execHostBridge === 'off' || config.execHostBridge === false
}

/**
 * Resolve one workspace binding (SSH DTO or provider-neutral record) from a raw
 * store value. Only SSH workspaces are routable.
 */
export function normalizeExecHostWorkspaceBinding(raw: unknown): ExecHostBridgeWorkspaceBinding | undefined {
  if (!isRecord(raw)) return undefined
  if (isRecord(raw.provider)) {
    const providerId = raw.provider.id
    if (typeof providerId === 'string' && providerId !== 'ssh') return undefined
  }
  let alias: string | undefined
  let remoteRoot: string | undefined
  let anchorPath: string | undefined
  let id: string | undefined
  let title: string | undefined
  if (typeof raw.alias === 'string') alias = raw.alias
  if (typeof raw.remoteRoot === 'string') remoteRoot = raw.remoteRoot
  if (typeof raw.anchorPath === 'string') anchorPath = raw.anchorPath
  if (typeof raw.id === 'string') id = raw.id
  if (typeof raw.title === 'string') title = raw.title
  if (isRecord(raw.provider)) {
    const ref = isRecord(raw.provider.connectionRef) ? raw.provider.connectionRef : undefined
    if (alias === undefined && ref !== undefined) {
      if (typeof ref.alias === 'string' && ref.alias !== '') alias = ref.alias
      else if (typeof ref.id === 'string' && ref.id !== '') alias = ref.id
    }
  }
  if (remoteRoot === undefined && isRecord(raw.location) && typeof raw.location.root === 'string') {
    remoteRoot = raw.location.root
  }
  if (anchorPath === undefined && isRecord(raw.anchor) && typeof raw.anchor.path === 'string') {
    anchorPath = raw.anchor.path
  }
  if (alias === undefined || alias === '' || remoteRoot === undefined || remoteRoot === '') return undefined
  const binding: ExecHostBridgeWorkspaceBinding = { alias, remoteRoot }
  if (id !== undefined) binding.id = id
  if (title !== undefined) binding.title = title
  if (anchorPath !== undefined) binding.anchorPath = anchorPath
  return binding
}

/**
 * Find the HardSSH workspace binding for a session cwd.
 *
 * Tries the store's synchronous anchor lookup first, then the async lookup and
 * finally a lexical longest-anchor-prefix match over `list()`. The last step
 * matters when the local anchor directory does not exist (e.g. before the
 * sidebar registry materializes it) and keeps routing deterministic.
 */
export async function findExecHostBinding(
  workspaces: ExecHostBridgeWorkspacesView | undefined,
  cwd: string,
): Promise<ExecHostBridgeWorkspaceBinding | undefined> {
  if (workspaces === undefined || typeof cwd !== 'string' || cwd === '') return undefined
  if (typeof workspaces.findByAnchorSync === 'function') {
    try {
      const found = normalizeExecHostWorkspaceBinding(workspaces.findByAnchorSync(cwd))
      if (found !== undefined) return found
    } catch {
      // Fall through to the async/lexical paths.
    }
  }
  if (typeof workspaces.findByAnchor === 'function') {
    try {
      const found = normalizeExecHostWorkspaceBinding(await workspaces.findByAnchor(cwd))
      if (found !== undefined) return found
    } catch {
      // Fall through to the lexical list match.
    }
  }
  if (typeof workspaces.list === 'function') {
    try {
      const records = await workspaces.list()
      if (!Array.isArray(records)) return undefined
      let best: ExecHostBridgeWorkspaceBinding | undefined
      let bestLength = -1
      for (const record of records) {
        const binding = normalizeExecHostWorkspaceBinding(record)
        if (binding === undefined || binding.anchorPath === undefined) continue
        const anchor = normalizeAnchorPath(binding.anchorPath)
        if (!isPathUnderAnchor(anchor, cwd)) continue
        if (anchor.length > bestLength) {
          best = binding
          bestLength = anchor.length
        }
      }
      return best
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Extract the agent/session/cwd from the `agent/created` payload. The official
 * payload is `{ agent }` where `agent.session.header` carries `cwd`,
 * `parentSession` and `isSeeded`; a few field spellings are accepted
 * defensively because the event is experimental.
 */
export function extractAgentSession(payload: unknown): ExecHostAgentSessionInfo | undefined {
  if (!isRecord(payload)) return undefined
  let agent: unknown = payload.agent
  let session: unknown = payload.session
  if (!isRecord(session) && isRecord(agent) && isRecord(agent.session)) session = agent.session
  if (!isRecord(session)) {
    if (isRecord(payload.header)) {
      session = payload
      if (!isRecord(agent)) agent = payload
    } else {
      return undefined
    }
  }
  const sessionRecord = session as Record<string, unknown>
  const header = isRecord(sessionRecord.header) ? sessionRecord.header : {}
  let cwd: string | undefined
  if (typeof header.cwd === 'string') cwd = header.cwd
  else if (typeof sessionRecord.cwd === 'string') cwd = sessionRecord.cwd
  const rawSignal = payload.signal
  const signal = isSignalLike(rawSignal) ? rawSignal : undefined
  const info: ExecHostAgentSessionInfo = {
    agent,
    session,
  }
  if (cwd !== undefined) info.cwd = cwd
  if (header.parentSession !== undefined) info.parentSession = header.parentSession
  else if (sessionRecord.parentSession !== undefined) info.parentSession = sessionRecord.parentSession
  if (header.isSeeded !== undefined) info.isSeeded = header.isSeeded
  else if (sessionRecord.isSeeded !== undefined) info.isSeeded = sessionRecord.isSeeded
  if (signal !== undefined) info.signal = signal
  return info
}

function isSignalLike(value: unknown): value is AbortSignal {
  return isRecord(value) && typeof value.aborted === 'boolean' && typeof value.addEventListener === 'function'
}

/**
 * Bind one session to one execution-host target through `execHostPolicy`.
 * Exported for tests and for callers that already know the target.
 *
 * On failure the previous allowed-hosts list is restored when the policy
 * exposes `allowedHosts(session)`, so a failed binding does not strand the
 * session on a host it never selected. The original error is rethrown.
 */
export async function bindSessionToExecHost(
  policy: ExecHostPolicyLike,
  session: unknown,
  agent: unknown,
  target: { kind: 'exec-host'; id: string; cwd: string },
  signal?: AbortSignal,
): Promise<void> {
  let previous: unknown[] | undefined
  if (typeof policy.allowedHosts === 'function') {
    try {
      const current = policy.allowedHosts(session)
      if (Array.isArray(current)) previous = current
    } catch {
      previous = undefined
    }
  }
  let applied = false
  try {
    policy.setAllowedHosts(session, [target])
    applied = true
    if (signal === undefined) await policy.setCurrentHost(agent, target)
    else await policy.setCurrentHost(agent, target, signal)
  } catch (error) {
    if (applied && previous !== undefined && previous.length > 0) {
      try {
        policy.setAllowedHosts(session, previous)
      } catch {
        // Best-effort restore; the original binding failure is what matters.
      }
    }
    throw error
  }
}

function readService(ctx: BridgeContextLike, name: string): unknown {
  try {
    const viaGet = ctx.get?.(name)
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch {
    // Fall through to direct property access.
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function isExecHostsRegistry(value: unknown): value is ExecHostsRegistryLike {
  return isRecord(value) && typeof value.handle === 'function' && typeof value.register === 'function'
}

function readExecHostsRegistry(ctx: BridgeContextLike): ExecHostsRegistryLike | undefined {
  const value = readService(ctx, 'execHosts')
  return isExecHostsRegistry(value) ? value : undefined
}

function readPolicy(ctx: BridgeContextLike): ExecHostPolicyLike | undefined {
  const value = readService(ctx, 'execHostPolicy')
  if (!isRecord(value)) return undefined
  if (typeof value.setAllowedHosts !== 'function' || typeof value.setCurrentHost !== 'function') return undefined
  return value as unknown as ExecHostPolicyLike
}

/**
 * Detect a co-loaded official `dsh-client-ui-exec-host` (`execHostOption`).
 * This is informational: HardSSH keeps routing only its own ledger anchors.
 */
export function detectExecHostConflict(ctx: unknown, override?: boolean): boolean {
  if (override !== undefined) return override === true
  const target = ctx as BridgeContextLike
  try {
    const option = readService(target, 'execHostOption')
    return option !== undefined && option !== null
  } catch {
    return false
  }
}

async function normalizeDaemonResult(value: unknown): Promise<DaemonLoadResult> {
  if (!isRecord(value)) return { available: false, reason: 'daemon loader returned no result' }
  if (value.available === false) {
    return { available: false, reason: typeof value.reason === 'string' ? value.reason : 'exec-host daemon is unavailable' }
  }
  if (typeof value.source === 'string') {
    if (value.available === true) {
      // Trust a complete loader result, but fill fields a hand-built fixture omitted.
      const loaded = value as unknown as LoadedExecHostDaemon
      try {
        const banner = isRecord(loaded.banner) && typeof loaded.banner.node === 'string'
          ? loaded.banner
          : parseDaemonBanner(value.source)
        const digest = typeof loaded.digest === 'string' && /^[0-9a-f]{64}$/i.test(loaded.digest)
          ? loaded.digest
          : createHash('sha256').update(value.source).digest('hex')
        return {
          ...loaded,
          available: true,
          path: typeof loaded.path === 'string' ? loaded.path : (typeof value.daemonPath === 'string' ? value.daemonPath : ''),
          daemonPath: typeof loaded.daemonPath === 'string' ? loaded.daemonPath : (typeof loaded.path === 'string' ? loaded.path : ''),
          source: value.source,
          digest,
          sha256: digest,
          digest12: digest.slice(0, 12),
          banner,
          metadata: isRecord(loaded.metadata) ? loaded.metadata : banner.metadata,
          node: banner.node,
        }
      } catch (error) {
        return { available: false, reason: `daemon banner is invalid: ${errorMessage(error)}` }
      }
    }
    // Raw `{ source }` fixture.
    try {
      const banner = isRecord(value.banner) && typeof value.banner.node === 'string'
        ? (value.banner as unknown as LoadedExecHostDaemon['banner'])
        : parseDaemonBanner(value.source)
      const digest = typeof value.digest === 'string' && /^[0-9a-f]{64}$/i.test(value.digest)
        ? value.digest
        : createHash('sha256').update(value.source).digest('hex')
      const loaded: LoadedExecHostDaemon = {
        available: true,
        path: typeof value.path === 'string' ? value.path : '',
        daemonPath: typeof value.daemonPath === 'string' ? value.daemonPath : (typeof value.path === 'string' ? value.path : ''),
        source: value.source,
        digest,
        sha256: digest,
        digest12: digest.slice(0, 12),
        banner,
        metadata: banner.metadata,
        node: banner.node,
      }
      if (banner.version !== undefined) loaded.version = banner.version
      if (banner.protocol !== undefined) loaded.protocol = banner.protocol
      if (banner.capabilities !== undefined) loaded.capabilities = banner.capabilities
      return loaded
    } catch (error) {
      return { available: false, reason: `daemon banner is invalid: ${errorMessage(error)}` }
    }
  }
  return { available: false, reason: 'daemon loader result has no source' }
}

/**
 * Mount the Plane 1 bridge.
 *
 * - `execHostBridge: 'off'` disables everything synchronously and reports a
 *   degraded/off health state (Plane 2 stays active).
 * - Otherwise the daemon is located lazily; if unavailable, the bridge reports
 *   degraded health and never calls `ctx.inject`.
 * - `execHosts` is injected dynamically only. Host registrations are keyed
 *   `hardssh-${alias}` and are torn down on dispose or when `execHosts` leaves.
 * - `agent/created` is handled by a fail-open async hook; all routing failures
 *   are logged and return the session to Plane 2 behavior.
 */
export function mountExecHostBridge(
  ctx: unknown,
  deps: ExecHostBridgeDeps = {},
  config: ExecHostBridgeConfig = {},
): ExecHostBridgeHandle {
  const context = (isRecord(ctx) ? ctx : {}) as BridgeContextLike
  const logger = deps.logger ?? (isRecord(context.logger) ? context.logger as ExecHostBridgeLogger : undefined)

  const log = (level: 'info' | 'warn' | 'error' | 'debug', message: string): void => {
    try {
      logger?.[level]?.(message)
    } catch {
      // Logging must never break the bridge or a session.
    }
  }

  const off = isExecHostBridgeOff(config)
  let disposed = false
  let daemonResult: DaemonLoadResult | undefined
  let loadedDaemon: LoadedExecHostDaemon | undefined
  let engine: ExecHostSshEngine | undefined = deps.engine
  let registry: ExecHostsRegistryLike | undefined
  let conflict = false
  let cleanupRuntime: (() => void) | undefined
  let disposeFiber: (() => unknown) | undefined
  let disposeSessionHook: (() => void) | undefined
  let sessionRoutingInstalled = false
  let readyResolve!: () => void
  const ready = new Promise<void>((resolve) => { readyResolve = resolve })
  const registered = new Map<string, RegisteredHost>()
  const nodeCapability = new Map<string, NodeCapability>()

  const status: ExecHostBridgeStatus = {
    enabled: !off,
    available: false,
    state: off ? 'off' : 'starting',
    reason: off ? 'execHostBridge is off; Plane 2 active' : 'exec-host bridge is starting; Plane 2 active',
    conflict: false,
    registered: [],
    hosts: {},
    nodeCapability: {},
    sessionRouting: false,
    daemon: { available: false },
  }

  const healthTarget = (): ExecHostBridgeHealthTarget | undefined => {
    if (deps.health !== undefined) return deps.health
    try {
      const value = readService(context, 'hardsshHealth')
      if (typeof value === 'function') return value as ExecHostBridgeHealthTarget
      if (isRecord(value) && typeof value.set === 'function') return value as unknown as ExecHostBridgeHealthRegistry
    } catch {
      // Health is optional.
    }
    return undefined
  }

  const reportHealth = (): void => {
    const target = healthTarget()
    if (target === undefined) return
    const value: ExecHostBridgeHealthValue = status.state === 'ready'
      ? { state: 'ready' }
      : { state: status.state === 'failed' ? 'failed' : 'degraded', ...(status.reason === undefined ? {} : { reason: status.reason }) }
    try {
      if (typeof target === 'function') target(value)
      else target.set(EXEC_HOST_BRIDGE_HEALTH_FEATURE, value)
    } catch {
      // A health registry that does not know this feature yet must not break us.
    }
  }

  const snapshot = (): ExecHostBridgeStatus => {
    const hosts: Record<string, ExecHostBridgeHostStatus> = {}
    const aliases: string[] = []
    for (const [alias, entry] of registered) {
      aliases.push(alias)
      hosts[alias] = {
        alias,
        handle: entry.handleId,
        displayName: entry.displayName,
        capability: nodeCapability.get(alias) ?? entry.capability,
      }
    }
    const capability: Record<string, NodeCapability> = {}
    for (const alias of aliases) capability[alias] = nodeCapability.get(alias) ?? 'unknown'
    return {
      enabled: status.enabled,
      available: status.available,
      state: status.state,
      ...(status.reason === undefined ? {} : { reason: status.reason }),
      conflict: status.conflict,
      registered: aliases,
      hosts,
      nodeCapability: capability,
      sessionRouting: status.sessionRouting,
      daemon: { ...status.daemon },
    }
  }

  const publish = (): void => {
    if (typeof deps.onStatusChange === 'function') {
      try {
        deps.onStatusChange(snapshot())
      } catch {
        // Observers are advisory.
      }
    }
  }

  const setState = (next: ExecHostBridgeState, reason?: string): void => {
    status.state = next
    status.reason = reason
    status.available = next !== 'off' && next !== 'starting' && next !== 'failed' && loadedDaemon !== undefined && registry !== undefined
    reportHealth()
    publish()
  }

  const readHostEntries = (): ExecHostBridgeHostEntry[] | undefined => {
    try {
      if (deps.hosts !== undefined && typeof deps.hosts.list === 'function') {
        const list = deps.hosts.list()
        if (Array.isArray(list)) {
          return list.filter((item): item is ExecHostBridgeHostEntry => isRecord(item) && typeof item.alias === 'string' && item.alias !== '')
        }
      }
    } catch (error) {
      log('debug', `exec-host bridge: host list failed: ${errorMessage(error)}`)
    }
    try {
      if (engine !== undefined && typeof engine.list === 'function') {
        const list = engine.list()
        if (Array.isArray(list)) {
          return list.filter((item): item is ExecHostBridgeHostEntry => isRecord(item) && typeof item.alias === 'string' && item.alias !== '')
        }
      }
    } catch (error) {
      log('debug', `exec-host bridge: engine host list failed: ${errorMessage(error)}`)
    }
    return undefined
  }

  const unregisterAlias = (alias: string): void => {
    const entry = registered.get(alias)
    if (entry === undefined) return
    registered.delete(alias)
    nodeCapability.delete(alias)
    try {
      entry.dispose()
    } catch (error) {
      log('debug', `exec-host bridge: unregister ${alias} failed: ${errorMessage(error)}`)
    }
  }

  const unregisterAll = (): void => {
    for (const alias of [...registered.keys()]) unregisterAlias(alias)
  }

  const onNodeCapability = (alias: string, capability: NodeCapability, error?: unknown): void => {
    nodeCapability.set(alias, capability)
    const entry = registered.get(alias)
    if (entry !== undefined) entry.capability = capability
    if (capability === 'unsupported') {
      const detail = error === undefined ? '' : `: ${errorMessage(error)}`
      log('warn', `exec-host bridge: host "${alias}" has no usable Node.js${detail}; sessions stay on Plane 2`)
    }
    publish()
  }

  const createTransportFor = (alias: string, handleId: string): ExecHostBridgeTransport | undefined => {
    if (loadedDaemon === undefined) return undefined
    try {
      if (typeof deps.createTransport === 'function') {
        const transport = deps.createTransport({
          alias,
          handle: handleId,
          daemon: loadedDaemon,
          engine,
          onNodeCapability,
        })
        if (transport === undefined || typeof transport.open !== 'function') {
          log('warn', `exec-host bridge: transport factory returned no transport for "${alias}"`)
          return undefined
        }
        return transport
      }
      if (engine === undefined) return undefined
      const forwarded = deps.transportOptions ?? {}
      const userCapability = (forwarded as { onNodeCapability?: ExecHostTransportOptions['onNodeCapability'] }).onNodeCapability
      const transport = createExecHostTransport({
        ...forwarded,
        engine,
        alias,
        daemon: loadedDaemon,
        logger: forwarded.logger ?? logger,
        onNodeCapability: (changedAlias, capability, error) => {
          onNodeCapability(changedAlias, capability, error)
          try {
            userCapability?.(changedAlias, capability, error)
          } catch {
            // Ignore custom listener failures.
          }
        },
      })
      return transport
    } catch (error) {
      log('warn', `exec-host bridge: cannot create transport for "${alias}": ${errorMessage(error)}`)
      return undefined
    }
  }

  const registerAlias = (alias: string, host?: ExecHostBridgeHostEntry): void => {
    if (registry === undefined || registered.has(alias) || disposed) return
    let handle: unknown
    try {
      handle = registry.handle(`${EXEC_HOST_HANDLE_PREFIX}${alias}`)
    } catch (error) {
      log('warn', `exec-host bridge: cannot allocate handle for "${alias}": ${errorMessage(error)}`)
      return
    }
    const handleId = typeof handle === 'string' && handle !== '' ? handle : `${EXEC_HOST_HANDLE_PREFIX}${alias}`
    const displayName = typeof host?.displayName === 'string' && host.displayName !== ''
      ? host.displayName
      : typeof host?.label === 'string' && host.label !== ''
        ? host.label
        : `HardSSH ${alias}`
    const transport = createTransportFor(alias, handleId)
    if (transport === undefined) return
    try {
      const dispose = registry.register({ handle, displayName }, transport)
      registered.set(alias, {
        alias,
        handle: typeof handle === 'string' ? handle : handleId,
        handleId,
        displayName,
        transport,
        dispose: typeof dispose === 'function' ? (dispose as () => void) : NOOP,
        capability: 'unknown',
      })
      if (!nodeCapability.has(alias)) nodeCapability.set(alias, 'unknown')
    } catch (error) {
      // Another provider may have registered the same handle already; never
      // clobber it or fail the plugin.
      log('warn', `exec-host bridge: cannot register "${handleId}": ${errorMessage(error)}`)
    }
  }

  const applyHosts = (entries: ExecHostBridgeHostEntry[], authoritative: boolean): void => {
    const wanted = new Set<string>()
    for (const host of entries) {
      if (typeof host.alias !== 'string' || host.alias === '') continue
      wanted.add(host.alias)
      if (!registered.has(host.alias)) registerAlias(host.alias, host)
    }
    if (authoritative) {
      for (const alias of [...registered.keys()]) {
        if (!wanted.has(alias)) unregisterAlias(alias)
      }
    }
  }

  const refreshFromWorkspaces = async (): Promise<void> => {
    if (disposed || registry === undefined || deps.workspaces === undefined || typeof deps.workspaces.list !== 'function') return
    try {
      const records = await deps.workspaces.list()
      if (!Array.isArray(records) || disposed || registry === undefined) return
      const entries: ExecHostBridgeHostEntry[] = []
      const seen = new Set<string>()
      for (const record of records) {
        const binding = normalizeExecHostWorkspaceBinding(record)
        if (binding === undefined || seen.has(binding.alias)) continue
        seen.add(binding.alias)
        entries.push({ alias: binding.alias })
      }
      if (entries.length > 0) applyHosts(entries, false)
      publish()
    } catch (error) {
      log('debug', `exec-host bridge: workspace alias refresh failed: ${errorMessage(error)}`)
    }
  }

  const syncHosts = (): void => {
    if (disposed || registry === undefined) return
    const entries = readHostEntries()
    if (entries !== undefined && entries.length > 0) {
      applyHosts(entries, true)
    } else {
      // No synchronous host source (or an empty one): derive aliases from the
      // workspace ledger asynchronously, without unregistering existing hosts.
      void refreshFromWorkspaces()
    }
    if (status.conflict) {
      status.reason = conflictReason()
    }
    status.registered = [...registered.keys()]
    publish()
  }

  const conflictReason = (): string => {
    const base = 'execHostOption from dsh-client-ui-exec-host is also loaded; HardSSH only routes anchors from its own workspace ledger to avoid double routing'
    return base
  }

  const routeAgentCreated = async (payload: unknown): Promise<ExecHostSessionRoutingDecision> => {
    try {
      if (disposed) return { routed: false, reason: 'disabled' }
      if (off) return { routed: false, reason: 'disabled' }
      if (daemonResult === undefined || daemonResult.available !== true || loadedDaemon === undefined) {
        return { routed: false, reason: 'daemon-unavailable' }
      }
      if (registry === undefined) return { routed: false, reason: 'exec-hosts-unavailable' }
      if (registered.size === 0) syncHosts()

      const info = extractAgentSession(payload)
      if (info === undefined) return { routed: false, reason: 'no-session' }
      if (info.parentSession !== undefined) return { routed: false, reason: 'child-session' }
      if (info.isSeeded === true) return { routed: false, reason: 'seeded-session' }
      if (typeof info.cwd !== 'string' || info.cwd === '') return { routed: false, reason: 'no-cwd' }
      if (info.agent === undefined) return { routed: false, reason: 'no-agent' }

      const binding = await findExecHostBinding(deps.workspaces, info.cwd)
      if (binding === undefined) return { routed: false, reason: 'not-hardssh-anchor' }

      let entry = registered.get(binding.alias)
      if (entry === undefined) {
        syncHosts()
        entry = registered.get(binding.alias)
      }
      if (entry === undefined) {
        return { routed: false, reason: 'host-not-registered', alias: binding.alias }
      }

      const capability = nodeCapability.get(binding.alias) ?? entry.capability
      if (capability === 'unsupported') {
        return { routed: false, reason: 'node-unsupported', alias: binding.alias }
      }

      const policy = readPolicy(context)
      if (policy === undefined) {
        log('debug', `exec-host bridge: execHostPolicy is unavailable; session for "${binding.alias}" stays on Plane 2`)
        return { routed: false, reason: 'policy-unavailable', alias: binding.alias }
      }

      const signal = info.signal
      const transport = entry.transport
      let shouldProbe = deps.probeOnSession !== false
      if (shouldProbe) {
        if (typeof deps.probeNode === 'function') {
          try {
            const result = await deps.probeNode(binding.alias, loadedDaemon, signal)
            if (result === false || (isRecord(result) && (result.satisfied === false || result.ok === false || result.available === false))) {
              onNodeCapability(binding.alias, 'unsupported', new ExecHostBridgeError('EXEC_HOST_SSH_NODE_NOT_FOUND', 'Node.js probe reported unavailable'))
              return { routed: false, reason: 'node-unsupported', alias: binding.alias }
            }
            if (nodeCapability.get(binding.alias) !== 'supported') onNodeCapability(binding.alias, 'supported')
          } catch (error) {
            if (isExecHostNodeNotFoundError(error)) {
              onNodeCapability(binding.alias, 'unsupported', error)
              return { routed: false, reason: 'node-unsupported', alias: binding.alias }
            }
            log('warn', `exec-host bridge: Node.js probe failed for "${binding.alias}": ${errorMessage(error)}; session stays on Plane 2`)
            return { routed: false, reason: 'probe-failed', alias: binding.alias, error: errorMessage(error) }
          }
        } else if (typeof transport.probe === 'function') {
          try {
            await transport.probe(signal)
            if (nodeCapability.get(binding.alias) !== 'supported') onNodeCapability(binding.alias, 'supported')
          } catch (error) {
            if (isExecHostNodeNotFoundError(error)) {
              onNodeCapability(binding.alias, 'unsupported', error)
              return { routed: false, reason: 'node-unsupported', alias: binding.alias }
            }
            log('warn', `exec-host bridge: Node.js probe failed for "${binding.alias}": ${errorMessage(error)}; session stays on Plane 2`)
            return { routed: false, reason: 'probe-failed', alias: binding.alias, error: errorMessage(error) }
          }
        }
      }

      const target = { kind: 'exec-host' as const, id: entry.handleId, cwd: binding.remoteRoot }
      try {
        await bindSessionToExecHost(policy, info.session, info.agent, target, signal)
      } catch (error) {
        if (isExecHostNodeNotFoundError(error) || errorCode(error) === 'EXEC_HOST_SSH_NODE_NOT_FOUND') {
          onNodeCapability(binding.alias, 'unsupported', error)
          return { routed: false, reason: 'node-unsupported', alias: binding.alias, error: errorMessage(error) }
        }
        log('warn', `exec-host bridge: cannot bind session to "${binding.alias}"; session stays on Plane 2: ${errorMessage(error)}`)
        return { routed: false, reason: 'binding-failed', alias: binding.alias, error: errorMessage(error) }
      }

      log('info', `exec-host bridge: session bound to "${binding.alias}" (${entry.handleId}) at ${binding.remoteRoot}`)
      try {
        deps.onSessionRouted?.({
          alias: binding.alias,
          handle: entry.handleId,
          remoteRoot: binding.remoteRoot,
          cwd: info.cwd,
          agent: info.agent,
          session: info.session,
        })
      } catch {
        // Observer failures do not undo a successful bind.
      }
      return { routed: true, alias: binding.alias, handle: entry.handleId, remoteRoot: binding.remoteRoot, cwd: info.cwd }
    } catch (error) {
      log('warn', `exec-host bridge: session routing failed; session stays on Plane 2: ${errorMessage(error)}`)
      return { routed: false, reason: 'error', error: errorMessage(error) }
    }
  }

  const installSessionHook = (): void => {
    if (sessionRoutingInstalled) return
    const handler = (payload: unknown): void => {
      // Never let a routing failure escape into the host's event dispatch.
      void routeAgentCreated(payload).catch((error: unknown) => {
        log('warn', `exec-host bridge: agent/created handler failed; session stays on Plane 2: ${errorMessage(error)}`)
      })
    }
    if (typeof deps.registerSessionHook === 'function') {
      try {
        const dispose = deps.registerSessionHook(handler)
        disposeSessionHook = typeof dispose === 'function' ? dispose : NOOP
        sessionRoutingInstalled = true
        status.sessionRouting = true
      } catch (error) {
        log('warn', `exec-host bridge: cannot install session hook: ${errorMessage(error)}`)
      }
      return
    }
    if (typeof context.on !== 'function') return
    let dispose: unknown
    try {
      dispose = context.on('agent/created', handler)
    } catch (error) {
      log('warn', `exec-host bridge: cannot listen for agent/created: ${errorMessage(error)}`)
      return
    }
    sessionRoutingInstalled = true
    status.sessionRouting = true
    disposeSessionHook = (): void => {
      if (typeof dispose === 'function') {
        try {
          dispose()
        } catch {
          // Already removed.
        }
        return
      }
      try {
        context.off?.('agent/created', handler)
      } catch {
        // Already removed.
      }
    }
  }

  const activateRegistry = (scoped: BridgeContextLike): (() => void) => {
    const injected = readExecHostsRegistry(scoped) ?? readExecHostsRegistry(context)
    if (injected === undefined) {
      setState('degraded', 'execHosts service is missing or incompatible; Plane 2 active')
      return NOOP
    }
    registry = injected
    conflict = detectExecHostConflict(context, deps.conflict)
    status.conflict = conflict
    if (conflict) {
      log('warn', `exec-host bridge: ${conflictReason()}`)
    }
    syncHosts()
    if (!disposed) {
      setState(conflict ? 'degraded' : 'ready', conflict ? conflictReason() : undefined)
    }
    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      unregisterAll()
      if (registry === injected) registry = undefined
      if (!disposed) {
        setState('degraded', 'execHosts service is no longer available; Plane 2 active')
      }
    }
    return cleanup
  }

  const start = async (): Promise<void> => {
    if (disposed || off) return
    try {
      // Resolve the daemon first: without it the bridge must not inject anything.
      let resolved: DaemonLoadResult | undefined
      try {
        if (typeof deps.daemon === 'function') resolved = await deps.daemon()
        else if (deps.daemon !== undefined) resolved = await normalizeDaemonResult(deps.daemon)
        else if (typeof deps.loadDaemon === 'function') resolved = await normalizeDaemonResult(await deps.loadDaemon())
        else resolved = await loadExecHostDaemon()
      } catch (error) {
        resolved = { available: false, reason: `daemon loader threw: ${errorMessage(error)}` }
      }
      if (disposed) return
      daemonResult = resolved ?? { available: false, reason: 'daemon loader returned no result' }
      if (daemonResult.available !== true) {
        status.daemon = { available: false, reason: daemonResult.reason }
        setState('degraded', `exec-host daemon unavailable: ${daemonResult.reason}; Plane 2 active`)
        log('warn', `exec-host bridge: ${daemonResult.reason}; staying on Plane 2`)
        return
      }
      loadedDaemon = daemonResult
      status.daemon = {
        available: true,
        digest: loadedDaemon.digest,
        node: loadedDaemon.node,
        ...(loadedDaemon.version === undefined ? {} : { version: loadedDaemon.version }),
        ...(loadedDaemon.path === undefined || loadedDaemon.path === '' ? {} : { path: loadedDaemon.path }),
      }
      if (engine === undefined && typeof deps.createTransport !== 'function') {
        setState('degraded', 'SSH engine is unavailable; Plane 2 active')
        return
      }
      if (typeof context.inject !== 'function') {
        setState('degraded', 'ctx.inject is unavailable; Plane 2 active')
        return
      }

      conflict = detectExecHostConflict(context, deps.conflict)
      status.conflict = conflict
      installSessionHook()
      try {
        const fiber = context.inject(['execHosts'], (scoped: BridgeContextLike) => {
          if (disposed) return NOOP
          cleanupRuntime = activateRegistry(scoped)
          return () => {
            if (cleanupRuntime !== undefined) cleanupRuntime()
          }
        })
        if (isRecord(fiber) && typeof fiber.dispose === 'function') {
          disposeFiber = fiber.dispose as () => unknown
        }
      } catch (error) {
        setState('degraded', `dynamic injection of execHosts failed: ${errorMessage(error)}; Plane 2 active`)
        log('warn', `exec-host bridge: dynamic injection of execHosts failed: ${errorMessage(error)}`)
        return
      }
      // If the callback did not run synchronously, the service is absent (or
      // activation is async). Publish the waiting state; a later activation
      // updates health to ready/degraded.
      if (registry === undefined && !disposed) {
        setState('degraded', 'execHosts service is not available; Plane 2 active')
      }
    } catch (error) {
      setState('degraded', `exec-host bridge failed to start: ${errorMessage(error)}; Plane 2 active`)
      log('warn', `exec-host bridge: failed to start: ${errorMessage(error)}`)
    } finally {
      readyResolve()
    }
  }

  const handle: ExecHostBridgeHandle = {
    get status(): ExecHostBridgeStatus {
      return snapshot()
    },
    getStatus(): ExecHostBridgeStatus {
      return snapshot()
    },
    ready,
    sync(): void {
      syncHosts()
    },
    routeAgentCreated,
    invalidate(alias?: string): void {
      const targets = alias === undefined ? [...registered.keys()] : [alias]
      for (const target of targets) {
        nodeCapability.set(target, 'unknown')
        const entry = registered.get(target)
        if (entry !== undefined) {
          entry.capability = 'unknown'
          try {
            entry.transport.resetNodeProbe?.()
          } catch {
            // Transport reset is best effort.
          }
        }
      }
      publish()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      try {
        disposeSessionHook?.()
      } catch {
        // Ignore hook teardown errors.
      }
      disposeSessionHook = undefined
      sessionRoutingInstalled = false
      status.sessionRouting = false
      if (disposeFiber !== undefined) {
        try {
          const pending = disposeFiber()
          if (isRecord(pending) && typeof (pending as { then?: unknown }).then === 'function') {
            void Promise.resolve(pending).catch(() => {})
          }
        } catch {
          // Fall through to the direct cleanup below.
        }
      }
      try {
        cleanupRuntime?.()
      } catch {
        // Cleanup is idempotent.
      }
      cleanupRuntime = undefined
      disposeFiber = undefined
      unregisterAll()
      registry = undefined
      status.registered = []
      status.enabled = false
      status.state = 'off'
      status.reason = 'exec-host bridge disposed; Plane 2 active'
      status.available = false
      reportHealth()
      publish()
    },
  }

  if (off) {
    reportHealth()
    publish()
    // ready was already resolved only now: resolve immediately for off.
    readyResolve()
    // Override ready? The promise above is already resolved; nothing else to do.
    return handle
  }

  reportHealth()
  publish()
  void start()
  return handle
}

/** Alias for callers that prefer the explicit factory naming. */
export const createExecHostBridge = mountExecHostBridge
