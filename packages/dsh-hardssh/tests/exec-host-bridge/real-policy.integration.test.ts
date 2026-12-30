/**
 * M4 integration with the real official `dsh-exec-host-policy` service.
 * Unlike bridge.test.ts's hand-rolled policy double, these tests construct
 * ExecHostPolicyService and verify its actual validation, selection record,
 * and rollback behavior through the bridge's agent/created flow.
 */
import { Context } from '@deepseek-ai/cordis'
import { ExecHostPolicyService } from '@deepseek-ai/dsh-exec-host-policy'
import { describe, expect, it, vi } from 'vitest'
import { mountExecHostBridge } from '../../src/exec-host-bridge/index.ts'

const DAEMON_SOURCE = '// dsh-exec-host-daemon {"version":"0.4.0-rc.2","protocol":{"major":1,"minor":0},"capabilities":[],"node":"^24.22.3 || >=26.13.1"}\nexport const daemon = true\n'
const BINDING = { alias: 'dev', remoteRoot: '/srv/app', anchorPath: '/anchors/ws1' }

function createFakeBridgeContext(services: Record<string, unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  const fibers: Array<{ dispose: () => void }> = []
  const ctx: any = {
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
        const cleanup = callback({ ...ctx, get: ctx.get })
        fiber.dispose = () => { if (typeof cleanup === 'function') cleanup() }
      }
      return fiber
    }),
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
  }
  return ctx
}

function fakeRegistry() {
  const handle = vi.fn((value: string) => value)
  const register = vi.fn(() => vi.fn())
  return { handle, register, list: vi.fn(() => []), get: vi.fn() }
}

function fakeTransport() {
  return {
    alias: 'dev',
    open: vi.fn(async () => { throw new Error('bridge policy tests do not open a daemon') }),
    probe: vi.fn(async () => ({ alias: 'dev', version: process.version, satisfied: true })),
    getNodeCapability: vi.fn(() => 'unknown'),
    resetNodeProbe: vi.fn(),
  }
}

function fakeWorkspaces() {
  return {
    findByAnchorSync: vi.fn((cwd: string) => (
      cwd === BINDING.anchorPath || cwd.startsWith(`${BINDING.anchorPath}/`) ? BINDING : undefined
    )),
    findByAnchor: vi.fn(async () => undefined),
    list: vi.fn(async () => [BINDING]),
  }
}

/** Stateful fake projections behind the real ExecHostPolicyService. */
function createPolicyDependencies() {
  const allowed = new Map<unknown, Array<Record<string, unknown>>>()
  const selected = new Map<unknown, { id: string; cwd: string } | undefined>()
  const setHostCalls: Array<{ agent: unknown; target: unknown }> = []
  let failNextSetHost = false
  const store = {
    allowed(session: unknown) {
      return allowed.get(session) ?? [{ kind: 'local' }]
    },
    allow(session: unknown, hosts: Array<Record<string, unknown>>) {
      allowed.set(session, structuredClone(hosts))
    },
    selected(session: unknown) {
      return selected.get(session)
    },
    severalMachines(session: unknown) {
      return (allowed.get(session) ?? [{ kind: 'local' }]).length > 1
    },
  }
  const workingDirectory = {
    async setHost(agent: { session?: unknown }, target: { id: string; cwd: string } | null) {
      setHostCalls.push({ agent, target })
      if (failNextSetHost) {
        failNextSetHost = false
        throw new Error('worktree host unsupported')
      }
      selected.set(agent.session, target === null ? undefined : { id: target.id, cwd: target.cwd })
    },
    host(session: unknown) {
      return selected.get(session)
    },
  }
  return {
    store,
    workingDirectory,
    setHostCalls,
    failNextSetHost: () => { failNextSetHost = true },
  }
}

function makePayload() {
  const session = { header: { cwd: '/anchors/ws1/sub' }, events: [] as unknown[] }
  const agent = { session }
  return { agent, session }
}

describe('real dsh-exec-host-policy integration', () => {
  it('binds a HardSSH session through the real policy service and default local→exec-host transition', async () => {
    const policyCtx = new Context()
    const harness = createPolicyDependencies()
    const policy = new ExecHostPolicyService(
      policyCtx,
      { localAlias: 'local' },
      harness.store as never,
      harness.workingDirectory as never,
    )
    const registry = fakeRegistry()
    const bridgeCtx = createFakeBridgeContext({ execHosts: registry, execHostPolicy: policy })
    const routed: unknown[] = []
    const handle = mountExecHostBridge(bridgeCtx, {
      daemon: { source: DAEMON_SOURCE },
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      createTransport: () => fakeTransport() as never,
      onSessionRouted: (info) => { routed.push(info) },
    })
    await handle.ready
    const payload = makePayload()

    // Exercise the automatically installed agent/created hook, not the
    // programmatic routing entry point.
    bridgeCtx.emit('agent/created', payload)
    await vi.waitFor(() => { expect(routed).toHaveLength(1) })
    expect(routed[0]).toMatchObject({
      alias: 'dev',
      handle: 'hardssh-dev',
      remoteRoot: '/srv/app/sub',
      cwd: '/anchors/ws1/sub',
    })
    // The real policy stored the allowed list and selection.
    expect(policy.allowedHosts(payload.session as never)).toEqual([
      { kind: 'exec-host', id: 'hardssh-dev', cwd: '/srv/app/sub' },
    ])
    expect(policy.currentHost(payload.session as never)).toEqual({
      kind: 'exec-host',
      id: 'hardssh-dev',
      cwd: '/srv/app/sub',
    })
    expect(harness.setHostCalls).toHaveLength(1)
    expect(harness.setHostCalls[0]!.target).toEqual({ id: 'hardssh-dev', cwd: '/srv/app/sub' })
    handle.dispose()
  })

  it('rolls the real policy allowed-host list back when selection fails', async () => {
    const policyCtx = new Context()
    const harness = createPolicyDependencies()
    const policy = new ExecHostPolicyService(
      policyCtx,
      { localAlias: 'local' },
      harness.store as never,
      harness.workingDirectory as never,
    )
    harness.failNextSetHost()

    const registry = fakeRegistry()
    const bridgeCtx = createFakeBridgeContext({ execHosts: registry, execHostPolicy: policy })
    const handle = mountExecHostBridge(bridgeCtx, {
      daemon: { source: DAEMON_SOURCE },
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: fakeWorkspaces(),
      createTransport: () => fakeTransport() as never,
    })
    await handle.ready
    const payload = makePayload()

    const decision = await handle.routeAgentCreated(payload)
    expect(decision).toMatchObject({ routed: false, reason: 'binding-failed', alias: 'dev' })
    expect(decision).toMatchObject({ error: expect.stringContaining('worktree host unsupported') })
    // The bridge restored the previous list through the real service.
    expect(policy.allowedHosts(payload.session as never)).toEqual([{ kind: 'local' }])
    expect(policy.currentHost(payload.session as never)).toEqual({ kind: 'local' })
    expect(harness.setHostCalls).toHaveLength(1)
    handle.dispose()
  })
})
