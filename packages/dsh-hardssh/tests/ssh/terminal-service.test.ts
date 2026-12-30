/** C7 regressions for the standalone PTY/exec terminal service. */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { Client, ClientChannel } from 'ssh2'
import { TerminalService } from '../../src/ssh/terminal/service.ts'

class FakeChannel extends EventEmitter {
  stderr = new EventEmitter()
  setWindow = vi.fn()
  write = vi.fn()
  end = vi.fn()
  close = vi.fn()
  pause = vi.fn()
  resume = vi.fn()
  signal = vi.fn()
}

function fakeClient(onShell: (stream: ClientChannel) => void): Client {
  const client = new EventEmitter() as EventEmitter & { end: ReturnType<typeof vi.fn>; shell: (...args: unknown[]) => void; exec: (...args: unknown[]) => void }
  client.end = vi.fn()
  client.shell = (_options: unknown, callback: (error?: Error, stream?: ClientChannel) => void) => {
    const stream = new FakeChannel()
    callback(undefined, stream as unknown as ClientChannel)
    onShell(stream as unknown as ClientChannel)
  }
  client.exec = (_command: unknown, callback: (error?: Error, stream?: ClientChannel) => void) => {
    const stream = new FakeChannel()
    callback(undefined, stream as unknown as ClientChannel)
    onShell(stream as unknown as ClientChannel)
  }
  return client as unknown as Client
}

describe('TerminalService shell/exec lifecycle', () => {
  it('buffers an early shell close and delivers it once onExit is assigned', async () => {
    let stream: FakeChannel | undefined
    const client = fakeClient((channel) => {
      stream = channel as unknown as FakeChannel
      // Simulate a remote shell that exits immediately, before the caller can
      // attach onExit after awaiting openShell().
      setTimeout(() => { (channel as unknown as FakeChannel).emit('close', 7) }, 0)
    })
    const service = new TerminalService({ connectStandalone: async () => ({ client, hops: [] }) })
    const session = await service.openShell('host', { cols: 80, rows: 24 })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(stream).toBeDefined()
    const onExit = vi.fn()
    session.onExit = onExit
    expect(onExit).toHaveBeenCalledTimes(1)
    expect(onExit).toHaveBeenCalledWith(7, undefined)
  })

  it('buffers an early exec exit and error similarly', async () => {
    const client = fakeClient((channel) => {
      setTimeout(() => { (channel as unknown as FakeChannel).emit('error', new Error('channel closed')) }, 0)
    })
    const service = new TerminalService({ connectStandalone: async () => ({ client, hops: [] }) })
    const session = await service.openExec('host', 'true')
    await new Promise(resolve => setTimeout(resolve, 10))
    const onExit = vi.fn()
    session.onExit = onExit
    expect(onExit).toHaveBeenCalledWith(null, 'channel closed')
  })

  it('resize forwards rows/cols and zero pixel dimensions', async () => {
    let stream: FakeChannel | undefined
    const client = fakeClient((channel) => { stream = channel as unknown as FakeChannel })
    const service = new TerminalService({ connectStandalone: async () => ({ client, hops: [] }) })
    const session = await service.openShell('host', { cols: 80, rows: 24 })
    session.resize(120, 40)
    expect(stream!.setWindow).toHaveBeenCalledWith(40, 120, 0, 0)
  })
})
