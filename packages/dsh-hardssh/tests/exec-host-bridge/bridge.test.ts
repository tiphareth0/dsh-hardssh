import { describe, expect, it, vi } from 'vitest'
import {
  bindSessionToExecHost,
  extractAgentSession,
  findExecHostBinding,
  mountExecHostBridge,
  normalizeExecHostWorkspaceBinding,
} from '../../src/exec-host-bridge/index.ts'

const DAEMON_SOURCE = '// dsh-exec-host-daemon {"version":"0.4.0-rc.2","protocol":{"major":1,"minor":0},"capabilities":[],"node":"^24.22.3 || >=26.13.1"}\nexport const daemon = true\n'
const BINDING = { alias: 'dev', remoteRoot: '/srv/app', anchorPath: '/anchors/ws1' }

function createFakeCtx(services: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  const fibers: Array<{ dispose: () => void }> = []
  const ctx: any = {
    services,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: vi.fn((name: string) => services[name]),
    on: vi.fn((event: string, listener: (payload: unknown) => unknown) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => { set.delete(listener) }
    }),
    off: vi.fn((event: string, listener: (payload: unknown) => unknown) => {
      listeners.get(event)?.delete(listener)
    }),
    inject: vi.fn((names: string[], callback: (scoped: any) => (() => void) | void) => {
      const fiber = { dispose: () => {} }
      fibers.push(fiber)
      if (names.every(name => services[name] !== undefined)) {
        const scoped = { ...ctx, get: ctx.get }
        const cleanup = callback(scoped)
        fiber.dispose = () => { if (typeof cleanup === 'function') cleanup() }
      }
      return fiber
    }),
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    listenerCount(event: string): number {
      return listeners.get(event)?.size ?? 0
    },
    fibers,
  }
  return ctx
}

function fakeRegistry() {
  const disposers: Array<ReturnType<typeof vi.fn>> = []
  const register = vi.fn(() => {
    const dispose = vi.fn()
    disposers.push(dispose)
    return dispose
  })
  const handle = vi.fn((value: string) => value)
  return { registry: { handle, register, list: vi.fn(() => []) }, handle, register, disposers }
}

function fakeTransport(overrides: Record<string, unknown> = {}) {
  return {
    alias: 'dev',
    open: vi.fn(async () => { throw new Error('open should not be called by the bridge tests') }),
    copy: vi.fn(async () => 'copied'),
    probe: vi.fn(async () => ({ alias: 'dev', version: 'v24.22.3', range: '^24.22.3 || >=26.13.1', satisfied: true, nodePath: 'node' })),
    getNodeCapability: vi.fn(() => 'unknown'),
    resetNodeProbe: vi.fn(),
    ...overrides,
  }
}

function fakePolicy(overrides: Record<string, unknown> = {}) {
  const allowed: unknown[] = [{ kind: 'local' }]
  const policy = {
    allowedHosts: vi.fn(() => allowed.slice()),
    setAllowedHosts: vi.fn((_session: unknown, hosts: unknown[]) => {
      allowed.splice(0, allowed.length, ...hosts)
    }),
    setCurrentHost: vi.fn(async () => {}),
    ...overrides,
  }
  return { policy, allowed }
}

function fakeWorkspaces(binding: typeof BINDING | undefined = BINDING) {
  return {
    findByAnchorSync: vi.fn((cwd: string) => {
      if (binding === undefined) return undefined
      return cwd === binding.anchorPath || cwd.startsWith(`${binding.anchorPath}/`) ? binding : undefined
    }),
    findByAnchor: vi.fn(async () => undefined),
    list: vi.fn(async () => (binding === undefined ? [] : [binding])),
  }
}

function makePayload(header: Record<string, unknown> = {}) {
  const session = { header: { cwd: '/anchors/ws1/sub', ...header } }
  const agent = { session }
  return { agent, session }
}

const health = () => ({ set: vi.fn() })

describe('bridge off and unavailable', () => {
  it('does not load the daemon, inject or hook when execHostBridge is off', async () => {
    const { registry } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry, execHostPolicy: fakePolicy().policy })
    const loadDaemon = vi.fn()
    const h = health()
    const handle = mountExecHostBridge(ctx, { loadDaemon, health: h, hosts: { list: () => [{ alias: 'dev' }] } }, { execHostBridge: 'off' })
    await handle.ready

    expect(loadDaemon).not.toHaveBeenCalled()
    expect(ctx.inject).not.toHaveBeenCalled()
    expect(ctx.on).not.toHaveBeenCalled()
    expect(h.set).toHaveBeenCalledWith('execHostBridge', expect.objectContaining({ state: 'degraded' }))
    expect(handle.status.enabled).toBe(false)
    expect(handle.status.state).toBe('off')
    await expect(handle.routeAgentCreated(makePayload())).resolves.toEqual({ routed: false, reason: 'disabled' })
  })

  it('degrades to Plane 2 without throwing when the daemon is unavailable', async () => {
    const { registry } = fakeRegistry()
    const policy = fakePolicy().policy
    const ctx = createFakeCtx({ execHosts: registry, execHostPolicy: policy })
    const h = health()
    const handle = mountExecHostBridge(ctx, {
      health: h,
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { available: false, reason: 'module @deepseek-ai/dsh-exec-host is not installed' },
      createTransport: () => fakeTransport(),
    })

    await expect(handle.ready).resolves.toBeUndefined()
    expect(ctx.inject).not.toHaveBeenCalled()
    expect(registry.register).not.toHaveBeenCalled()
    expect(handle.status.state).toBe('degraded')
    expect(handle.status.available).toBe(false)
    expect(h.set).toHaveBeenLastCalledWith('execHostBridge', expect.objectContaining({
      state: 'degraded',
      reason: expect.stringContaining('not installed'),
    }))
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'daemon-unavailable' })
    expect(policy.setCurrentHost).not.toHaveBeenCalled()
  })

  it('stays on Plane 2 when execHosts is not mounted', async () => {
    const policy = fakePolicy().policy
    const ctx = createFakeCtx({ execHostPolicy: policy })
    const h = health()
    const handle = mountExecHostBridge(ctx, {
      health: h,
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    })

    await handle.ready
    expect(ctx.inject).toHaveBeenCalledWith(['execHosts'], expect.any(Function))
    expect(handle.status.state).toBe('degraded')
    expect(handle.status.reason).toMatch(/execHosts/)
    expect(h.set).toHaveBeenLastCalledWith('execHostBridge', expect.objectContaining({ state: 'degraded' }))
    // The hook still exists and quietly declines to bind.
    expect(ctx.listenerCount('agent/created')).toBe(1)
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'exec-hosts-unavailable' })
    expect(policy.setCurrentHost).not.toHaveBeenCalled()
  })

  it('never throws from mount with a minimal/absent context and does not crash on routing', async () => {
    const handle = mountExecHostBridge({} as never, { daemon: { available: false, reason: 'offline' } }, {})
    await expect(handle.ready).resolves.toBeUndefined()
    await expect(handle.routeAgentCreated({})).resolves.toMatchObject({ routed: false, reason: 'daemon-unavailable' })
    expect(() => handle.dispose()).not.toThrow()

    const bare = mountExecHostBridge(undefined, { daemon: { available: false, reason: 'offline' } }, { execHostBridge: 'off' })
    await expect(bare.ready).resolves.toBeUndefined()
  })
})

describe('host registration and lifecycle', () => {
  it('registers one hardssh-<alias> handle per host and unregisters on sync/dispose', async () => {
    const { registry, handle: handleSpy, disposers } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry })
    let hostList = [{ alias: 'dev' }, { alias: 'prod' }]
    const createTransport = vi.fn(() => fakeTransport())
    const handle = mountExecHostBridge(ctx, {
      hosts: { list: () => hostList },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport,
    }, {})

    await handle.ready
    expect(handleSpy).toHaveBeenCalledWith('hardssh-dev')
    expect(handleSpy).toHaveBeenCalledWith('hardssh-prod')
    expect(registry.register).toHaveBeenCalledTimes(2)
    expect(registry.register).toHaveBeenCalledWith(
      { handle: 'hardssh-dev', displayName: expect.stringContaining('dev') },
      expect.objectContaining({ open: expect.any(Function), copy: expect.any(Function) }),
    )
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ alias: 'dev', handle: 'hardssh-dev' }))
    expect(handle.status.registered.sort()).toEqual(['dev', 'prod'])
    expect(handle.status.state).toBe('ready')
    expect(handle.status.available).toBe(true)

    hostList = [{ alias: 'dev' }]
    handle.sync()
    // 'prod' was removed, so its disposer runs and 'dev' stays registered.
    expect(disposers[1]).toHaveBeenCalledTimes(1)
    expect(disposers[0]).not.toHaveBeenCalled()
    expect(handle.status.registered).toEqual(['dev'])

    handle.dispose()
    expect(disposers[0]).toHaveBeenCalledTimes(1)
    expect(disposers[1]).toHaveBeenCalledTimes(1)
    expect(handle.status.enabled).toBe(false)
    expect(handle.status.state).toBe('off')
    expect(handle.status.registered).toEqual([])
    expect(ctx.listenerCount('agent/created')).toBe(0)
  })

  it('falls back to workspace aliases when no host view is available', async () => {
    const { registry } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry })
    const handle = mountExecHostBridge(ctx, {
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    }, {})

    await handle.ready
    await vi.waitFor(() => expect(registry.register).toHaveBeenCalledTimes(1))
    expect(handle.status.registered).toEqual(['dev'])
  })

  it('does not let a duplicate-registration error break the bridge', async () => {
    const { registry } = fakeRegistry()
    registry.register.mockImplementation(() => { throw new Error('Execution host "hardssh-dev" is already registered') })
    const ctx = createFakeCtx({ execHosts: registry, logger: { warn: vi.fn() } })
    const handle = mountExecHostBridge(ctx, {
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    }, {})

    await expect(handle.ready).resolves.toBeUndefined()
    expect(handle.status.registered).toEqual([])
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('already registered'))
  })
})

describe('execHostOption conflict detection', () => {
  it('reports degraded health when dsh-client-ui-exec-host is co-loaded but keeps routing its own anchors', async () => {
    const { registry } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry, execHostOption: { available: true } })
    const h = health()
    const handle = mountExecHostBridge(ctx, {
      health: h,
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    }, {})

    await handle.ready
    expect(handle.status.conflict).toBe(true)
    expect(handle.status.state).toBe('degraded')
    expect(handle.status.available).toBe(true)
    expect(registry.register).toHaveBeenCalledTimes(1)
    expect(h.set).toHaveBeenLastCalledWith('execHostBridge', expect.objectContaining({
      state: 'degraded',
      reason: expect.stringContaining('execHostOption'),
    }))
  })

  it('reports ready health when no conflict exists', async () => {
    const { registry } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry })
    const h = health()
    const handle = mountExecHostBridge(ctx, {
      health: h,
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    }, {})

    await handle.ready
    expect(handle.status.conflict).toBe(false)
    expect(h.set).toHaveBeenLastCalledWith('execHostBridge', { state: 'ready' })
  })
})

describe('agent/created routing', () => {
  async function mounted(overrides: {
    transport?: Record<string, unknown>
    policy?: Record<string, unknown>
    workspaces?: ReturnType<typeof fakeWorkspaces>
    services?: Record<string, unknown>
  } = {}) {
    const { registry } = fakeRegistry()
    const { policy } = fakePolicy(overrides.policy)
    const workspaces = overrides.workspaces ?? fakeWorkspaces()
    const transport = fakeTransport(overrides.transport)
    const services = { execHosts: registry, execHostPolicy: policy, ...overrides.services }
    const ctx = createFakeCtx(services)
    const handle = mountExecHostBridge(ctx, {
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces,
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => transport,
    }, {})
    await handle.ready
    return { ctx, handle, policy, transport, workspaces }
  }

  it('binds a HardSSH-anchored session through execHostPolicy', async () => {
    const { ctx, handle, policy, transport } = await mounted()
    const payload = makePayload()
    ctx.emit('agent/created', payload)

    await vi.waitFor(() => expect(policy.setCurrentHost).toHaveBeenCalledTimes(1))
    const target = { kind: 'exec-host', id: 'hardssh-dev', cwd: '/srv/app/sub' }
    expect(transport.probe).toHaveBeenCalledTimes(1)
    expect(policy.setAllowedHosts).toHaveBeenCalledWith(payload.session, [target])
    expect(policy.setCurrentHost).toHaveBeenCalledWith(payload.agent, target)
    expect(handle.status.hosts.dev?.capability).toBe('supported')
  })

  it('returns the routing decision from the programmatic entry point', async () => {
    const { handle, policy } = await mounted()
    const payload = makePayload()
    await expect(handle.routeAgentCreated(payload)).resolves.toEqual({
      routed: true,
      alias: 'dev',
      handle: 'hardssh-dev',
      remoteRoot: '/srv/app/sub',
      cwd: '/anchors/ws1/sub',
    })
    expect(policy.setCurrentHost).toHaveBeenCalledTimes(1)
  })

  it('skips child, seeded, cwd-less and non-anchor sessions with zero policy calls', async () => {
    const { handle, policy } = await mounted()
    await expect(handle.routeAgentCreated(makePayload({ parentSession: 'parent-session' }))).resolves.toMatchObject({ routed: false, reason: 'child-session' })
    await expect(handle.routeAgentCreated(makePayload({ isSeeded: true }))).resolves.toMatchObject({ routed: false, reason: 'seeded-session' })
    await expect(handle.routeAgentCreated(makePayload({ cwd: '' }))).resolves.toMatchObject({ routed: false, reason: 'no-cwd' })
    await expect(handle.routeAgentCreated(makePayload({ cwd: '/somewhere/else' }))).resolves.toMatchObject({ routed: false, reason: 'not-hardssh-anchor' })
    await expect(handle.routeAgentCreated({ session: { header: { cwd: '/anchors/ws1/sub' } } })).resolves.toMatchObject({ routed: false, reason: 'no-agent' })
    expect(policy.setAllowedHosts).not.toHaveBeenCalled()
    expect(policy.setCurrentHost).not.toHaveBeenCalled()
  })

  it('stays on Plane 2 when execHostPolicy is not loaded', async () => {
    const { registry } = fakeRegistry()
    const ctx = createFakeCtx({ execHosts: registry })
    const handle = mountExecHostBridge(ctx, {
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      daemon: { source: DAEMON_SOURCE },
      createTransport: () => fakeTransport(),
    }, {})
    await handle.ready
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'policy-unavailable' })
  })

  it('catches a setCurrentHost failure, restores previous allowed hosts, and does not throw', async () => {
    const { handle, policy } = await mounted({
      policy: { setCurrentHost: vi.fn(async () => { throw new Error('working directory refused') }) },
    })
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'binding-failed' })
    expect(policy.setAllowedHosts).toHaveBeenCalledTimes(2)
    expect(policy.setAllowedHosts).toHaveBeenNthCalledWith(1, expect.anything(), [{ kind: 'exec-host', id: 'hardssh-dev', cwd: '/srv/app/sub' }])
    expect(policy.setAllowedHosts).toHaveBeenNthCalledWith(2, expect.anything(), [{ kind: 'local' }])
  })

  it('treats a Node probe failure as unsupported and remembers it for the next session', async () => {
    const nodeError = Object.assign(new Error('node: command not found'), { code: 'EXEC_HOST_SSH_NODE_NOT_FOUND' })
    const probe = vi.fn(async () => { throw nodeError })
    const { handle, policy } = await mounted({ transport: { probe } })

    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'node-unsupported' })
    expect(handle.status.nodeCapability.dev).toBe('unsupported')
    expect(policy.setCurrentHost).not.toHaveBeenCalled()

    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'node-unsupported' })
    expect(probe).toHaveBeenCalledTimes(1)

    handle.invalidate('dev')
    expect(handle.status.nodeCapability.dev).toBe('unknown')
  })

  it('treats a transport without probe as routable (probe optional)', async () => {
    const transport = fakeTransport()
    delete (transport as { probe?: unknown }).probe
    const { handle, policy } = await mounted({ transport })
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: true })
    expect(policy.setCurrentHost).toHaveBeenCalledTimes(1)
  })

  it('does not reject even if the injected probe throws an unexpected error', async () => {
    const { handle, policy } = await mounted({
      transport: { probe: vi.fn(async () => { throw new Error('ssh unreachable') }) },
    })
    await expect(handle.routeAgentCreated(makePayload())).resolves.toMatchObject({ routed: false, reason: 'probe-failed' })
    expect(policy.setCurrentHost).not.toHaveBeenCalled()
  })
})

describe('helpers', () => {
  it('normalizes SSH DTOs and generic workspace records', () => {
    expect(normalizeExecHostWorkspaceBinding({ alias: 'dev', remoteRoot: '/srv', anchorPath: '/a' })).toEqual({
      alias: 'dev',
      remoteRoot: '/srv',
      anchorPath: '/a',
    })
    expect(normalizeExecHostWorkspaceBinding({
      id: 'w1',
      title: 'App',
      provider: { id: 'ssh', connectionRef: { id: 'ref', alias: 'dev' } },
      location: { kind: 'posix', root: '/srv' },
      anchor: { path: '/a', mode: 'managed' },
    })).toMatchObject({ alias: 'dev', remoteRoot: '/srv', anchorPath: '/a', id: 'w1', title: 'App' })
    expect(normalizeExecHostWorkspaceBinding({ provider: { id: 'local' }, location: { root: '/x' } })).toBeUndefined()
  })

  it('finds a binding lexically when the anchor directory does not exist', async () => {
    const workspaces = {
      list: vi.fn(async () => [{ id: 'w1', provider: { id: 'ssh', connectionRef: { id: 'dev' } }, location: { root: '/srv/app' }, anchor: { path: '/anchors/ws1' } }]),
    }
    await expect(findExecHostBinding(workspaces, '/anchors/ws1/sub/dir')).resolves.toMatchObject({ alias: 'dev', remoteRoot: '/srv/app' })
    await expect(findExecHostBinding(workspaces, '/anchors/other')).resolves.toBeUndefined()
    await expect(findExecHostBinding(undefined, '/anchors/ws1')).resolves.toBeUndefined()
  })

  it('extracts agent/session/cwd from the official payload shape and rejects malformed ones', () => {
    const payload = makePayload()
    const info = extractAgentSession(payload)
    expect(info?.cwd).toBe('/anchors/ws1/sub')
    expect(info?.agent).toBe(payload.agent)
    expect(info?.session).toBe(payload.session)
    expect(extractAgentSession(undefined)).toBeUndefined()
    expect(extractAgentSession({ nope: true })).toBeUndefined()
  })

  it('bindSessionToExecHost calls the documented policy methods', async () => {
    const { policy } = fakePolicy()
    const session = { id: 's' }
    const agent = { session }
    const target = { kind: 'exec-host' as const, id: 'hardssh-dev', cwd: '/srv/app' }
    await bindSessionToExecHost(policy, session, agent, target)
    expect(policy.setAllowedHosts).toHaveBeenCalledWith(session, [target])
    expect(policy.setCurrentHost).toHaveBeenCalledWith(agent, target)
  })
})
