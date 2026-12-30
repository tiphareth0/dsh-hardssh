import { describe, expect, it, vi } from 'vitest'
import {
  PortForwardManager,
  forwardPortKey,
  type TunnelCloseRequest,
  type TunnelOpenRequest,
} from '../../src/sdk/port-forward.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const opens: Array<{ alias: string; options: TunnelOpenRequest }> = []
  const closes: Array<{ alias: string; options: TunnelCloseRequest }> = []
  let nextId = 0
  let gate: Promise<void> | undefined
  let failNext: Error | undefined
  const manager = new PortForwardManager({
    alias: 'prod',
    openTunnel: async (alias, options) => {
      opens.push({ alias, options })
      if (gate !== undefined) await gate
      if (failNext !== undefined) {
        const error = failNext
        failNext = undefined
        throw error
      }
      nextId += 1
      return { id: `tun-${nextId}`, localPort: 40000 + nextId }
    },
    closeTunnel: async (alias, options) => {
      closes.push({ alias, options })
    },
  })
  return {
    manager,
    opens,
    closes,
    setGate(promise: Promise<void> | undefined) { gate = promise },
    failNext(error: Error) { failNext = error },
  }
}

describe('PortForwardManager', () => {
  it('reuses one tunnel for the same key and only closes after the last dispose', async () => {
    const { manager, opens, closes } = setup()
    const first = await manager.forwardPort(8080)
    const second = await manager.forwardPort(8080)

    expect(opens).toHaveLength(1)
    expect(opens[0]).toEqual({
      alias: 'prod',
      options: { remoteHost: '127.0.0.1', remotePort: 8080, localPort: undefined },
    })
    expect(first.localHost).toBe('127.0.0.1')
    expect(first.localPort).toBe(40001)
    expect(second.localPort).toBe(40001)
    expect(first.url).toBe('http://127.0.0.1:40001')
    expect(manager.size).toBe(1)

    await first.dispose()
    expect(closes).toHaveLength(0)
    // A second dispose on the same handle must not decrement the refcount again.
    await first.dispose()
    expect(closes).toHaveLength(0)

    await second.dispose()
    expect(closes).toEqual([{
      alias: 'prod',
      options: { id: 'tun-1', localPort: 40001, remoteHost: '127.0.0.1', remotePort: 8080 },
    }])
    await second.dispose()
    expect(closes).toHaveLength(1)
    expect(manager.size).toBe(0)
  })

  it('deduplicates concurrent requests while the first open is in flight', async () => {
    const { manager, opens, closes, setGate } = setup()
    const gate = deferred()
    setGate(gate.promise)
    const firstPromise = manager.forwardPort(9000)
    const secondPromise = manager.forwardPort(9000)
    await vi.waitFor(() => expect(opens).toHaveLength(1))
    expect(manager.size).toBe(1)

    gate.resolve()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.localPort).toBe(second.localPort)
    expect(opens).toHaveLength(1)

    await first.dispose()
    expect(closes).toHaveLength(0)
    await second.dispose()
    expect(closes).toHaveLength(1)
  })

  it('keys tunnels by alias, remoteHost, and remotePort', async () => {
    const { manager, opens } = setup()
    const a = await manager.forwardPort(9000)
    const b = await manager.forwardPort(9000, { remoteHost: '10.0.0.5' })
    const c = await manager.forwardPort(9001)
    expect(opens).toHaveLength(3)
    expect(new Set([a.localPort, b.localPort, c.localPort]).size).toBe(3)
    expect(forwardPortKey('prod', '127.0.0.1', 9000)).toBe('prod:127.0.0.1:9000')

    await a.dispose()
    await b.dispose()
    await c.dispose()
  })

  it('rejects a pre-aborted signal without opening a tunnel', async () => {
    const { manager, opens } = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(manager.forwardPort(8080, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(opens).toHaveLength(0)
    expect(manager.size).toBe(0)
  })

  it('closes the tunnel when the signal aborts after the handle was returned', async () => {
    const { manager, closes } = setup()
    const controller = new AbortController()
    const handle = await manager.forwardPort(8080, { signal: controller.signal })
    controller.abort()
    await vi.waitFor(() => expect(closes).toHaveLength(1))
    await handle.dispose()
    expect(closes).toHaveLength(1)
  })

  it('closes a tunnel that finishes opening after its caller aborted', async () => {
    const { manager, opens, closes, setGate } = setup()
    const gate = deferred()
    setGate(gate.promise)
    const controller = new AbortController()
    const promise = manager.forwardPort(8080, { signal: controller.signal })
    await vi.waitFor(() => expect(opens).toHaveLength(1))
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    gate.resolve()
    await vi.waitFor(() => expect(closes).toHaveLength(1))
    await vi.waitFor(() => expect(manager.size).toBe(0))
  })

  it('does not retain a failed open and retries cleanly', async () => {
    const { manager, opens, closes, failNext } = setup()
    failNext(new Error('tunnel failed'))
    await expect(manager.forwardPort(8080)).rejects.toThrow('tunnel failed')
    expect(manager.size).toBe(0)

    const handle = await manager.forwardPort(8080)
    expect(opens).toHaveLength(2)
    expect(handle.localPort).toBe(40001)
    await handle.dispose()
    expect(closes).toHaveLength(1)
  })

  it('manager.dispose force-closes all tunnels exactly once and is idempotent', async () => {
    const { manager, closes } = setup()
    const first = await manager.forwardPort(8080)
    const second = await manager.forwardPort(8081)
    await manager.dispose()
    expect(closes).toHaveLength(2)
    await manager.dispose()
    expect(closes).toHaveLength(2)
    await expect(manager.forwardPort(8082)).rejects.toThrow(/disposed/)

    await first.dispose()
    await second.dispose()
    expect(closes).toHaveLength(2)
  })

  it('adapts an engine with startTunnel/stopTunnel by default', async () => {
    const startTunnel = vi.fn(async () => ({ id: 'engine-1', localPort: 41234 }))
    const stopTunnel = vi.fn(() => true)
    const manager = new PortForwardManager({
      alias: 'prod',
      engine: { startTunnel, stopTunnel },
    })
    const handle = await manager.forwardPort(5432, { localPort: 15432 })
    expect(startTunnel).toHaveBeenCalledWith('prod', {
      remotePort: 5432,
      remoteHost: '127.0.0.1',
      localPort: 15432,
    })
    expect(handle.localPort).toBe(41234)
    await handle.dispose()
    expect(stopTunnel).toHaveBeenCalledWith('engine-1')
    expect(stopTunnel).toHaveBeenCalledTimes(1)
  })

  it('uses an endpoint-provided close() when no closeTunnel function is supplied', async () => {
    let closed = 0
    const manager = new PortForwardManager({
      alias: 'prod',
      openTunnel: async () => ({ localPort: 45000, close: () => { closed += 1 } }),
    })
    const handle = await manager.forwardPort(80)
    await handle.dispose()
    expect(closed).toBe(1)
  })
})
