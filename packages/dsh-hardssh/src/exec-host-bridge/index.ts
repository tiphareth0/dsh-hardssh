/**
 * Optional Plane 1 bridge connecting HardSSH's SSH hosts and workspace ledger
 * to DSH 0.4.0's `ctx.execHosts` and `ctx.execHostPolicy` services.
 *
 * Fail-open everywhere: absent `execHosts`, unavailable daemon, or missing
 * remote Node.js keeps sessions on Plane 2 (`SwitchFileSystem` / `SwitchSubprocessRuntime`).
 *
 * @module dsh-hardssh/exec-host-bridge
 */

import { isPathUnderAnchor, normalizeAnchorPath, translateAnchorPath } from '../shared/path-utils.ts'
import {
  errorMessage,
  isRecord,
  loadExecHostDaemon,
  parseDaemonBanner,
  sha256Hex,
  type DaemonLoadResult,
  type LoadedExecHostDaemon,
} from './daemon-loader.ts'
import {
  createExecHostTransport,
  ExecHostBridgeError,
  isExecHostNodeNotFoundError,
  type ExecHostBridgeTransport,
  type ExecHostSshEngine,
  type ExecHostTransportOptions,
  type NodeCapability,
} from './transport.ts'

export const EXEC_HOST_HANDLE_PREFIX = 'hardssh-'
export const EXEC_HOST_BRIDGE_HEALTH_FEATURE = 'execHostBridge'
export const EXEC_HOST_REMOTE_CACHE_DIR = '.cache/dsh-hardssh'

export type ExecHostBridgeMode = 'auto' | 'off'
export interface ExecHostBridgeConfig { execHostBridge?: ExecHostBridgeMode | boolean }
export interface ExecHostBridgeLogger { info?(m: string): void; warn?(m: string): void; error?(m: string): void; debug?(m: string): void }
export interface ExecHostBridgeHealthValue { state: 'ready' | 'degraded' | 'failed'; reason?: string }
export interface ExecHostBridgeHealthRegistry { set(feature: string, value: ExecHostBridgeHealthValue): void }
export type ExecHostBridgeHealthTarget = ExecHostBridgeHealthRegistry | ((value: ExecHostBridgeHealthValue) => void)
export interface ExecHostBridgeHostEntry { alias: string; displayName?: string; label?: string }
export interface ExecHostBridgeHostsView { list(): ReadonlyArray<ExecHostBridgeHostEntry> }
export interface ExecHostBridgeWorkspaceBinding { alias: string; remoteRoot: string; anchorPath?: string; id?: string; title?: string }
export interface ExecHostBridgeWorkspacesView {
  findByAnchorSync?(path: string): unknown
  findByAnchor?(path: string): Promise<unknown> | unknown
  list?(): Promise<ReadonlyArray<unknown>> | ReadonlyArray<unknown>
}

export interface ExecHostPolicyLike {
  allowedHosts(session: unknown): ReadonlyArray<unknown>
  setAllowedHosts(session: unknown, allowed: ReadonlyArray<unknown>): Promise<void> | void
  setCurrentHost(agent: unknown, target: unknown, signal?: AbortSignal): Promise<void> | void
}

export interface ExecHostsRegistryLike {
  handle(id: string): unknown
  register(descriptor: { handle: unknown; displayName: string }, transport: unknown): (() => void) | void
}

export interface ExecHostBridgeDeps {
  engine?: ExecHostSshEngine
  hosts?: ExecHostBridgeHostsView
  workspaces?: ExecHostBridgeWorkspacesView
  health?: ExecHostBridgeHealthTarget
  logger?: ExecHostBridgeLogger
  daemon?: DaemonLoadResult | { source: string; digest?: string; node?: string; banner?: { node: string }; path?: string; daemonPath?: string } | (() => Promise<DaemonLoadResult> | DaemonLoadResult)
  loadDaemon?: () => Promise<DaemonLoadResult> | DaemonLoadResult
  createTransport?: (args: { alias: string; handle: string; daemon: LoadedExecHostDaemon; engine?: ExecHostSshEngine; onNodeCapability: (a: string, c: NodeCapability, e?: unknown) => void }) => ExecHostBridgeTransport
  transportOptions?: Partial<Omit<ExecHostTransportOptions, 'engine' | 'alias' | 'daemon'>>
  probeNode?: (alias: string, daemon: LoadedExecHostDaemon, signal?: AbortSignal) => Promise<boolean | { satisfied?: boolean; ok?: boolean; available?: boolean } | void>
  probeOnSession?: boolean
  registerSessionHook?: (handler: (payload: unknown) => Promise<void> | void) => (() => void) | void
  conflict?: boolean
  onStatusChange?: (status: ExecHostBridgeStatus) => void
  onSessionRouted?: (info: { alias: string; handle: string; remoteRoot: string; cwd: string; agent: unknown; session: unknown }) => void
}

export interface ExecHostBridgeHostStatus { alias: string; handle: string; displayName: string; capability: NodeCapability }
export type ExecHostBridgeState = 'off' | 'starting' | 'ready' | 'degraded' | 'failed'
export interface ExecHostBridgeDaemonStatus { available: boolean; reason?: string; digest?: string; node?: string; version?: string; path?: string }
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
  | 'disabled' | 'daemon-unavailable' | 'exec-hosts-unavailable' | 'no-session' | 'child-session'
  | 'seeded-session' | 'no-cwd' | 'no-agent' | 'not-hardssh-anchor' | 'host-not-registered'
  | 'node-unsupported' | 'policy-unavailable' | 'probe-failed' | 'binding-failed' | 'error'

export type ExecHostSessionRoutingDecision =
  | { routed: true; alias: string; handle: string; remoteRoot: string; cwd: string }
  | { routed: false; reason: ExecHostSessionRoutingReason; alias?: string; error?: string }

export interface ExecHostBridgeHandle {
  readonly status: ExecHostBridgeStatus
  getStatus(): ExecHostBridgeStatus
  readonly ready: Promise<void>
  sync(): void
  routeAgentCreated(payload: unknown): Promise<ExecHostSessionRoutingDecision>
  invalidate(alias?: string): void
  dispose(): void
}

export interface ExecHostAgentSessionInfo {
  agent: unknown
  session: unknown
  cwd?: string
  parentSession?: string
  isSeeded?: boolean
  signal?: AbortSignal
}

interface BridgeContextLike {
  get?(name: string): unknown
  inject?(names: string[], cb: (scoped: BridgeContextLike) => (() => void) | void): { dispose?: () => unknown } | void
  on?(event: string, listener: (payload: unknown) => unknown): unknown
  off?(event: string, listener: (payload: unknown) => unknown): void
  logger?: ExecHostBridgeLogger
  [key: string]: unknown
}

interface RegisteredHost {
  alias: string
  handleId: string
  displayName: string
  transport: ExecHostBridgeTransport
  dispose: () => void
  capability: NodeCapability
}

const NOOP = (): void => {}
const CONFLICT_REASON = 'execHostOption from dsh-client-ui-exec-host is also loaded; HardSSH only routes anchors from its own workspace ledger to avoid double routing'

export function isExecHostBridgeOff(config?: ExecHostBridgeConfig | null): boolean {
  return isRecord(config) && (config.execHostBridge === 'off' || config.execHostBridge === false)
}

export function normalizeExecHostWorkspaceBinding(raw: unknown): ExecHostBridgeWorkspaceBinding | undefined {
  if (!isRecord(raw)) return undefined
  if (isRecord(raw.provider) && typeof raw.provider.id === 'string' && raw.provider.id !== 'ssh') return undefined
  const ref = isRecord(raw.provider) && isRecord(raw.provider.connectionRef) ? raw.provider.connectionRef : undefined
  const alias = typeof raw.alias === 'string' ? raw.alias
    : typeof ref?.alias === 'string' && ref.alias !== '' ? ref.alias
      : typeof ref?.id === 'string' && ref.id !== '' ? ref.id : undefined
  const remoteRoot = typeof raw.remoteRoot === 'string' ? raw.remoteRoot
    : isRecord(raw.location) && typeof raw.location.root === 'string' ? raw.location.root : undefined
  if (!alias || !remoteRoot) return undefined
  const anchorPath = typeof raw.anchorPath === 'string' ? raw.anchorPath
    : isRecord(raw.anchor) && typeof raw.anchor.path === 'string' ? raw.anchor.path : undefined
  return {
    alias,
    remoteRoot,
    ...(anchorPath !== undefined ? { anchorPath } : {}),
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
  }
}

export async function findExecHostBinding(
  workspaces: ExecHostBridgeWorkspacesView | undefined,
  cwd: string,
): Promise<ExecHostBridgeWorkspaceBinding | undefined> {
  if (!workspaces || !cwd) return undefined
  if (typeof workspaces.findByAnchorSync === 'function') {
    try { const hit = normalizeExecHostWorkspaceBinding(workspaces.findByAnchorSync(cwd)); if (hit) return hit } catch { /* fall through */ }
  }
  if (typeof workspaces.findByAnchor === 'function') {
    try { const hit = normalizeExecHostWorkspaceBinding(await workspaces.findByAnchor(cwd)); if (hit) return hit } catch { /* fall through */ }
  }
  if (typeof workspaces.list === 'function') {
    try {
      const records = await workspaces.list()
      let best: ExecHostBridgeWorkspaceBinding | undefined
      let bestLen = -1
      for (const rec of records ?? []) {
        const b = normalizeExecHostWorkspaceBinding(rec)
        if (b?.anchorPath && isPathUnderAnchor(b.anchorPath, cwd)) {
          const len = normalizeAnchorPath(b.anchorPath).length
          if (len > bestLen) { best = b; bestLen = len }
        }
      }
      return best
    } catch { /* ignore */ }
  }
  return undefined
}

export function extractAgentSession(payload: unknown): ExecHostAgentSessionInfo | undefined {
  if (!isRecord(payload)) return undefined
  const agent = payload.agent
  const session = payload.session ?? (isRecord(agent) ? agent.session : undefined)
  if (!isRecord(session)) return undefined
  const header = isRecord(session.header) ? session.header : undefined
  const cwd = typeof header?.cwd === 'string' ? header.cwd : typeof session.cwd === 'string' ? session.cwd : undefined
  const parent = typeof header?.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
  const isSeeded = payload.isSeeded === true || header?.isSeeded === true ? true : undefined
  const sig = payload.signal
  const signal = isRecord(sig) && typeof sig.aborted === 'boolean' ? sig as unknown as AbortSignal : undefined
  return { agent, session, ...(cwd !== undefined ? { cwd } : {}), ...(parent !== undefined ? { parentSession: parent } : {}), ...(isSeeded ? { isSeeded } : {}), ...(signal ? { signal } : {}) }
}

export async function bindSessionToExecHost(
  policy: ExecHostPolicyLike,
  session: unknown,
  agent: unknown,
  target: { kind: 'exec-host'; id: string; cwd: string },
  signal?: AbortSignal,
): Promise<void> {
  const prev = [...(policy.allowedHosts(session) ?? [])]
  await policy.setAllowedHosts(session, [target])
  try {
    if (signal === undefined) await policy.setCurrentHost(agent, target)
    else await policy.setCurrentHost(agent, target, signal)
  } catch (error) {
    try { await policy.setAllowedHosts(session, prev) } catch { /* best-effort rollback */ }
    throw error
  }
}

function readService(ctx: BridgeContextLike, name: string): unknown {
  try { return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name] } catch { return undefined }
}

export function detectExecHostConflict(ctx: unknown, override?: boolean): boolean {
  if (typeof override === 'boolean') return override
  if (!isRecord(ctx)) return false
  return readService(ctx as BridgeContextLike, 'execHostOption') !== undefined
}

async function normalizeDaemonInput(value: unknown): Promise<DaemonLoadResult> {
  if (!isRecord(value)) return { available: false, reason: 'daemon loader returned no result' }
  if (value.available === false) return { available: false, reason: typeof value.reason === 'string' && value.reason ? value.reason : 'daemon unavailable' }
  if (typeof value.source !== 'string' || value.source === '') return { available: false, reason: 'daemon source is empty' }
  const source = value.source
  const digest = typeof value.digest === 'string' && value.digest ? value.digest : sha256Hex(source)
  const path = typeof value.path === 'string' ? value.path : typeof value.daemonPath === 'string' ? value.daemonPath : ''
  const rawNode = typeof value.node === 'string' ? value.node : isRecord(value.banner) && typeof value.banner.node === 'string' ? value.banner.node : undefined
  const banner = isRecord(value.banner) && typeof value.banner.raw === 'string'
    ? value.banner as unknown as LoadedExecHostDaemon['banner']
    : rawNode
      ? { raw: `// dsh-exec-host-daemon ${JSON.stringify({ node: rawNode })}`, metadata: { node: rawNode }, node: rawNode.trim() }
      : parseDaemonBanner(source)
  return {
    available: true,
    path,
    daemonPath: path,
    source,
    digest,
    sha256: digest,
    digest12: digest.slice(0, 12),
    banner,
    metadata: banner.metadata,
    node: banner.node,
    ...(banner.version !== undefined ? { version: banner.version } : {}),
    ...(banner.protocol !== undefined ? { protocol: banner.protocol } : {}),
    ...(banner.capabilities !== undefined ? { capabilities: banner.capabilities } : {}),
  }
}

export function mountExecHostBridge(
  ctx: unknown,
  deps: ExecHostBridgeDeps = {},
  config: ExecHostBridgeConfig = {},
): ExecHostBridgeHandle {
  const context = (isRecord(ctx) ? ctx : {}) as BridgeContextLike
  const logger = deps.logger ?? (isRecord(context.logger) ? context.logger as ExecHostBridgeLogger : undefined)
  const log = (level: keyof ExecHostBridgeLogger, msg: string): void => { try { logger?.[level]?.(msg) } catch { /* ignore */ } }

  const off = isExecHostBridgeOff(config)
  let disposed = false
  let loadedDaemon: LoadedExecHostDaemon | undefined
  let registry: ExecHostsRegistryLike | undefined
  let cleanupRuntime: (() => void) | undefined
  let disposeFiber: (() => unknown) | undefined
  let disposeSessionHook: (() => void) | undefined
  let sessionRoutingInstalled = false
  let readyResolve!: () => void
  const ready = new Promise<void>(r => { readyResolve = r })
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

  const reportHealth = (): void => {
    const raw = deps.health ?? readService(context, 'hardsshHealth')
    if (raw === undefined) return
    const val: ExecHostBridgeHealthValue = status.state === 'ready'
      ? { state: 'ready' }
      : { state: status.state === 'failed' ? 'failed' : 'degraded', ...(status.reason ? { reason: status.reason } : {}) }
    try {
      if (typeof raw === 'function') (raw as (v: ExecHostBridgeHealthValue) => void)(val)
      else if (isRecord(raw) && typeof raw.set === 'function') (raw as unknown as ExecHostBridgeHealthRegistry).set(EXEC_HOST_BRIDGE_HEALTH_FEATURE, val)
    } catch { /* optional */ }
  }

  const snapshot = (): ExecHostBridgeStatus => {
    const hosts: Record<string, ExecHostBridgeHostStatus> = {}
    const capability: Record<string, NodeCapability> = {}
    const aliases: string[] = []
    for (const [alias, entry] of registered) {
      const cap = nodeCapability.get(alias) ?? entry.capability
      aliases.push(alias)
      hosts[alias] = { alias, handle: entry.handleId, displayName: entry.displayName, capability: cap }
      capability[alias] = cap
    }
    return {
      ...status,
      ...(status.reason === undefined ? {} : { reason: status.reason }),
      registered: aliases,
      hosts,
      nodeCapability: capability,
      daemon: { ...status.daemon },
    }
  }

  const publish = (): void => { try { deps.onStatusChange?.(snapshot()) } catch { /* advisory */ } }
  const setState = (next: ExecHostBridgeState, reason?: string): void => {
    status.state = next
    status.reason = reason
    status.available = next !== 'off' && next !== 'starting' && next !== 'failed' && loadedDaemon !== undefined && registry !== undefined
    reportHealth()
    publish()
  }

  const onNodeCapability = (alias: string, cap: NodeCapability, error?: unknown): void => {
    nodeCapability.set(alias, cap)
    const entry = registered.get(alias)
    if (entry) entry.capability = cap
    if (cap === 'unsupported') log('warn', `exec-host bridge: host "${alias}" has no usable Node.js${error ? `: ${errorMessage(error)}` : ''}; sessions stay on Plane 2`)
    publish()
  }

  const unregisterAlias = (alias: string): void => {
    const entry = registered.get(alias)
    if (!entry) return
    registered.delete(alias)
    nodeCapability.delete(alias)
    try { entry.dispose() } catch { /* ignore */ }
  }

  const registerAlias = (alias: string, host?: ExecHostBridgeHostEntry): void => {
    if (!registry || !loadedDaemon || registered.has(alias) || disposed) return
    let handle: unknown
    try { handle = registry.handle(`${EXEC_HOST_HANDLE_PREFIX}${alias}`) } catch (e) { log('warn', `exec-host bridge: handle error for "${alias}": ${errorMessage(e)}`); return }
    const handleId = typeof handle === 'string' && handle ? handle : `${EXEC_HOST_HANDLE_PREFIX}${alias}`
    const displayName = (typeof host?.displayName === 'string' && host.displayName) || (typeof host?.label === 'string' && host.label) || `HardSSH ${alias}`

    let transport: ExecHostBridgeTransport | undefined
    try {
      if (deps.createTransport) {
        transport = deps.createTransport({ alias, handle: handleId, daemon: loadedDaemon, engine: deps.engine, onNodeCapability })
      } else if (deps.engine) {
        const fwd = deps.transportOptions ?? {}
        transport = createExecHostTransport({
          ...fwd,
          engine: deps.engine,
          alias,
          daemon: loadedDaemon,
          logger: fwd.logger ?? logger,
          onNodeCapability: (a, c, e) => { onNodeCapability(a, c, e); try { fwd.onNodeCapability?.(a, c, e) } catch { /* ignore */ } },
        })
      }
    } catch (e) {
      log('warn', `exec-host bridge: transport error for "${alias}": ${errorMessage(e)}`)
      return
    }
    if (!transport || typeof transport.open !== 'function') return
    try {
      const dispose = registry.register({ handle, displayName }, transport)
      registered.set(alias, { alias, handleId, displayName, transport, dispose: typeof dispose === 'function' ? dispose : NOOP, capability: 'unknown' })
      if (!nodeCapability.has(alias)) nodeCapability.set(alias, 'unknown')
    } catch (e) {
      log('warn', `exec-host bridge: cannot register "${handleId}": ${errorMessage(e)}`)
    }
  }

  const applyHosts = (entries: ExecHostBridgeHostEntry[], authoritative: boolean): void => {
    const wanted = new Set<string>()
    for (const h of entries) {
      if (!h.alias) continue
      wanted.add(h.alias)
      if (!registered.has(h.alias)) registerAlias(h.alias, h)
    }
    if (authoritative) {
      for (const alias of [...registered.keys()]) { if (!wanted.has(alias)) unregisterAlias(alias) }
    }
  }

  const syncHosts = (): void => {
    if (disposed || !registry) return
    const listFrom = (src: unknown): ExecHostBridgeHostEntry[] | undefined => {
      try {
        const arr = typeof (src as { list?: unknown })?.list === 'function' ? (src as { list(): unknown }).list() : undefined
        if (!Array.isArray(arr)) return undefined
        return arr.filter((x): x is ExecHostBridgeHostEntry => isRecord(x) && typeof x.alias === 'string' && x.alias !== '')
      } catch { return undefined }
    }
    const entries = listFrom(deps.hosts) ?? listFrom(deps.engine)
    if (entries && entries.length > 0) {
      applyHosts(entries, true)
    } else if (typeof deps.workspaces?.list === 'function') {
      void Promise.resolve(deps.workspaces.list()).then((records) => {
        if (disposed || !registry || !Array.isArray(records)) return
        const seen = new Set<string>()
        const derived: ExecHostBridgeHostEntry[] = []
        for (const r of records) {
          const b = normalizeExecHostWorkspaceBinding(r)
          if (b && !seen.has(b.alias)) { seen.add(b.alias); derived.push({ alias: b.alias }) }
        }
        if (derived.length > 0) applyHosts(derived, false)
        publish()
      }).catch(() => {})
    }
    if (status.conflict) status.reason = CONFLICT_REASON
    status.registered = [...registered.keys()]
    publish()
  }

  const routeAgentCreated = async (payload: unknown): Promise<ExecHostSessionRoutingDecision> => {
    try {
      if (disposed || off) return { routed: false, reason: 'disabled' }
      if (!loadedDaemon) return { routed: false, reason: 'daemon-unavailable' }
      if (!registry) return { routed: false, reason: 'exec-hosts-unavailable' }
      if (registered.size === 0) syncHosts()

      const info = extractAgentSession(payload)
      if (!info) return { routed: false, reason: 'no-session' }
      if (info.parentSession !== undefined) return { routed: false, reason: 'child-session' }
      if (info.isSeeded) return { routed: false, reason: 'seeded-session' }
      if (!info.cwd) return { routed: false, reason: 'no-cwd' }
      if (info.agent === undefined) return { routed: false, reason: 'no-agent' }

      const binding = await findExecHostBinding(deps.workspaces, info.cwd)
      if (!binding) return { routed: false, reason: 'not-hardssh-anchor' }

      let entry = registered.get(binding.alias)
      if (!entry) { syncHosts(); entry = registered.get(binding.alias) }
      if (!entry) return { routed: false, reason: 'host-not-registered', alias: binding.alias }
      if ((nodeCapability.get(binding.alias) ?? entry.capability) === 'unsupported') {
        return { routed: false, reason: 'node-unsupported', alias: binding.alias }
      }

      const rawPolicy = readService(context, 'execHostPolicy')
      const policy = isRecord(rawPolicy) && typeof rawPolicy.allowedHosts === 'function' && typeof rawPolicy.setAllowedHosts === 'function' && typeof rawPolicy.setCurrentHost === 'function'
        ? rawPolicy as unknown as ExecHostPolicyLike : undefined
      if (!policy) return { routed: false, reason: 'policy-unavailable', alias: binding.alias }

      if (deps.probeOnSession !== false) {
        try {
          if (deps.probeNode) {
            const res = await deps.probeNode(binding.alias, loadedDaemon, info.signal)
            if (res === false || (isRecord(res) && (res.satisfied === false || res.ok === false || res.available === false))) {
              throw new ExecHostBridgeError('EXEC_HOST_SSH_NODE_NOT_FOUND', 'Node.js probe reported unavailable')
            }
          } else if (typeof entry.transport.probe === 'function') {
            await entry.transport.probe(info.signal)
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
      }

      const targetCwd = binding.anchorPath ? translateAnchorPath(binding.anchorPath, binding.remoteRoot, info.cwd) : binding.remoteRoot
      const target = { kind: 'exec-host' as const, id: entry.handleId, cwd: targetCwd }
      try {
        await bindSessionToExecHost(policy, info.session, info.agent, target, info.signal)
      } catch (error) {
        if (isExecHostNodeNotFoundError(error)) {
          onNodeCapability(binding.alias, 'unsupported', error)
          return { routed: false, reason: 'node-unsupported', alias: binding.alias, error: errorMessage(error) }
        }
        log('warn', `exec-host bridge: cannot bind session to "${binding.alias}": ${errorMessage(error)}`)
        return { routed: false, reason: 'binding-failed', alias: binding.alias, error: errorMessage(error) }
      }

      log('info', `exec-host bridge: session bound to "${binding.alias}" (${entry.handleId}) at ${targetCwd}`)
      try { deps.onSessionRouted?.({ alias: binding.alias, handle: entry.handleId, remoteRoot: targetCwd, cwd: info.cwd, agent: info.agent, session: info.session }) } catch { /* advisory */ }
      return { routed: true, alias: binding.alias, handle: entry.handleId, remoteRoot: targetCwd, cwd: info.cwd }
    } catch (error) {
      log('warn', `exec-host bridge: session routing failed: ${errorMessage(error)}`)
      return { routed: false, reason: 'error', error: errorMessage(error) }
    }
  }

  const installSessionHook = (): void => {
    if (sessionRoutingInstalled) return
    const handler = (payload: unknown): Promise<void> => routeAgentCreated(payload).then(() => undefined, () => undefined)
    if (deps.registerSessionHook) {
      const dispose = deps.registerSessionHook(handler)
      disposeSessionHook = typeof dispose === 'function' ? dispose : NOOP
      sessionRoutingInstalled = true
      status.sessionRouting = true
      return
    }
    if (typeof context.on !== 'function') return
    const dispose = context.on('agent/created', handler)
    sessionRoutingInstalled = true
    status.sessionRouting = true
    disposeSessionHook = typeof dispose === 'function' ? (dispose as () => void) : () => { try { context.off?.('agent/created', handler) } catch { /* ignore */ } }
  }

  const start = async (): Promise<void> => {
    if (disposed || off) return
    try {
      let resolved: DaemonLoadResult
      try {
        const raw = typeof deps.daemon === 'function' ? await deps.daemon()
          : deps.daemon !== undefined ? await normalizeDaemonInput(deps.daemon)
            : deps.loadDaemon ? await normalizeDaemonInput(await deps.loadDaemon())
              : await loadExecHostDaemon()
        resolved = raw ?? { available: false, reason: 'daemon loader returned no result' }
      } catch (e) {
        resolved = { available: false, reason: `daemon loader threw: ${errorMessage(e)}` }
      }
      if (disposed) return
      if (!resolved.available) {
        status.daemon = { available: false, reason: resolved.reason }
        setState('degraded', `exec-host daemon unavailable: ${resolved.reason}; Plane 2 active`)
        log('warn', `exec-host bridge: ${resolved.reason}; staying on Plane 2`)
        return
      }
      loadedDaemon = resolved
      status.daemon = {
        available: true,
        digest: loadedDaemon.digest,
        node: loadedDaemon.node,
        ...(loadedDaemon.version ? { version: loadedDaemon.version } : {}),
        ...(loadedDaemon.path ? { path: loadedDaemon.path } : {}),
      }
      if (!deps.engine && !deps.createTransport) { setState('degraded', 'SSH engine is unavailable; Plane 2 active'); return }
      if (typeof context.inject !== 'function') { setState('degraded', 'ctx.inject is unavailable; Plane 2 active'); return }

      status.conflict = detectExecHostConflict(context, deps.conflict)
      installSessionHook()
      const fiber = context.inject(['execHosts'], (scoped) => {
        if (disposed) return NOOP
        const rawReg = readService(scoped, 'execHosts') ?? readService(context, 'execHosts')
        const reg = isRecord(rawReg) && typeof rawReg.handle === 'function' && typeof rawReg.register === 'function'
          ? rawReg as unknown as ExecHostsRegistryLike : undefined
        if (!reg) { setState('degraded', 'execHosts service is missing or incompatible; Plane 2 active'); return NOOP }
        registry = reg
        status.conflict = detectExecHostConflict(context, deps.conflict)
        if (status.conflict) log('warn', `exec-host bridge: ${CONFLICT_REASON}`)
        syncHosts()
        if (!disposed) setState(status.conflict ? 'degraded' : 'ready', status.conflict ? CONFLICT_REASON : undefined)
        let cleaned = false
        cleanupRuntime = () => {
          if (cleaned) return
          cleaned = true
          for (const alias of [...registered.keys()]) unregisterAlias(alias)
          if (registry === reg) registry = undefined
          if (!disposed) setState('degraded', 'execHosts service is no longer available; Plane 2 active')
        }
        return cleanupRuntime
      })
      if (isRecord(fiber) && typeof fiber.dispose === 'function') disposeFiber = fiber.dispose as () => unknown
      if (!registry && !disposed) setState('degraded', 'execHosts service is not available; Plane 2 active')
    } catch (e) {
      setState('degraded', `exec-host bridge failed to start: ${errorMessage(e)}; Plane 2 active`)
    } finally {
      readyResolve()
    }
  }

  const handle: ExecHostBridgeHandle = {
    get status() { return snapshot() },
    getStatus: snapshot,
    ready,
    sync: syncHosts,
    routeAgentCreated,
    invalidate(alias?: string) {
      for (const target of alias === undefined ? [...registered.keys()] : [alias]) {
        nodeCapability.set(target, 'unknown')
        const entry = registered.get(target)
        if (entry) { entry.capability = 'unknown'; try { entry.transport.resetNodeProbe?.() } catch { /* ignore */ } }
      }
      publish()
    },
    dispose() {
      if (disposed) return
      disposed = true
      try { disposeSessionHook?.() } catch { /* ignore */ }
      disposeSessionHook = undefined
      sessionRoutingInstalled = false
      status.sessionRouting = false
      try { void Promise.resolve(disposeFiber?.()).catch(() => {}) } catch { /* ignore */ }
      try { cleanupRuntime?.() } catch { /* ignore */ }
      cleanupRuntime = undefined
      disposeFiber = undefined
      for (const alias of [...registered.keys()]) unregisterAlias(alias)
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

  reportHealth()
  publish()
  if (off) { readyResolve(); return handle }
  void start()
  return handle
}

export const createExecHostBridge = mountExecHostBridge
