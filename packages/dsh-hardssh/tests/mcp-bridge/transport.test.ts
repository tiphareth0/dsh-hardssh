import { describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessRuntime,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import { createSshStdioTransport } from '../../src/mcp-bridge/index.ts'
import { createSshStdioTransport as sdkCreateSshStdioTransport } from '../../src/sdk/index.ts'

interface FakeMcpProcess {
  spec: SubprocessSpawnSpec
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  readonly terminated: number
  finish(code?: number | null, signal?: NodeJS.Signals | null): void
}

function setup() {
  const spawned: FakeMcpProcess[] = []
  let spawnError: Error | undefined
  const runtime = {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      if (spawnError !== undefined) {
        const error = spawnError
        spawnError = undefined
        throw error
      }
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let resolveDone!: (outcome: SubprocessOutcome) => void
      let settled = false
      const done = new Promise<SubprocessOutcome>((resolve) => { resolveDone = resolve })
      const proc: FakeMcpProcess = {
        spec,
        stdin,
        stdout,
        stderr,
        terminated: 0,
        finish(code = 0, signal = null) {
          if (settled) return
          settled = true
          resolveDone({ exitCode: code, signal })
          stdout.end()
          stderr.end()
          stdin.end()
        },
      }
      const handle: SubprocessHandle = {
        stdin,
        stdout,
        stderr,
        control: undefined,
        collected: {},
        done,
        terminate() {
          // `terminated` is declared readonly on the test shape; count on a cast.
          ;(proc as { terminated: number }).terminated += 1
          proc.finish(null, 'SIGTERM')
        },
        waitForExit() {
          return done.then(() => true)
        },
      }
      spawned.push(proc)
      return handle
    },
  } as unknown as SubprocessRuntime
  return {
    runtime,
    spawned,
    target: { subprocess: runtime, root: '/srv/app' },
    failNext(error: Error) { spawnError = error },
  }
}

describe('createSshStdioTransport', () => {
  it('is re-exported from the sdk entry', () => {
    expect(sdkCreateSshStdioTransport).toBe(createSshStdioTransport)
  })

  it('spawns the remote command with piped stdio in start()', async () => {
    const { runtime, spawned } = setup()
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, {
      command: 'node',
      args: ['server.js', '--stdio'],
      cwd: '/srv/app/remote',
      env: { MCP_LOG: '1' },
    })
    await transport.start()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.spec).toMatchObject({
      argv: ['node', 'server.js', '--stdio'],
      cwd: '/srv/app/remote',
      env: { MCP_LOG: '1' },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 3000,
    })
    await transport.close()
    expect(spawned[0]!.terminated).toBe(1)
  })

  it('round-trips newline-framed JSON-RPC in both directions', async () => {
    const { runtime, spawned } = setup()
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, { command: 'node' })
    const messages: unknown[] = []
    const errors: Error[] = []
    transport.onmessage = message => messages.push(message)
    transport.onerror = error => errors.push(error)
    await transport.start()

    const received: string[] = []
    spawned[0]!.stdin.on('data', (chunk: Buffer) => { received.push(chunk.toString('utf8')) })
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    }
    await transport.send(request)
    await new Promise(resolve => setImmediate(resolve))
    expect(received.join('')).toBe(`${JSON.stringify(request)}\n`)

    // Split one response across chunks and send a second message in the next chunk.
    spawned[0]!.stdout.write('{"jsonrpc":"2.0","id":1,"result":')
    await new Promise(resolve => setImmediate(resolve))
    spawned[0]!.stdout.write('{"ok":true}}\n{"jsonrpc":"2.0","method":"notifications/progress","params":{"n":1}}\n')
    await new Promise(resolve => setImmediate(resolve))
    expect(messages).toEqual([
      { jsonrpc: '2.0', id: 1, result: { ok: true } },
      { jsonrpc: '2.0', method: 'notifications/progress', params: { n: 1 } },
    ])
    expect(errors).toEqual([])
    await transport.close()
  })

  it('reports invalid JSON via onerror and keeps decoding multibyte UTF-8 across chunks', async () => {
    const { runtime, spawned } = setup()
    const stderr: Buffer[] = []
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, {
      command: 'node',
      onStderr: chunk => { stderr.push(chunk) },
    })
    const messages: unknown[] = []
    const errors: Error[] = []
    transport.onmessage = message => messages.push(message)
    transport.onerror = error => errors.push(error)
    await transport.start()

    spawned[0]!.stdout.write('not json\n')
    const payload = Buffer.from('{"jsonrpc":"2.0","result":"héllo ✓"}\n', 'utf8')
    const splitAt = payload.indexOf(Buffer.from('é', 'utf8')) + 1
    spawned[0]!.stdout.write(payload.subarray(0, splitAt))
    spawned[0]!.stdout.write(payload.subarray(splitAt))
    spawned[0]!.stderr.write('log line\n')
    await new Promise(resolve => setImmediate(resolve))

    expect(errors).toHaveLength(1)
    expect(errors[0]!.message).toContain('invalid JSON')
    expect(messages).toEqual([{ jsonrpc: '2.0', result: 'héllo ✓' }])
    expect(Buffer.concat(stderr).toString('utf8')).toBe('log line\n')
    await transport.close()
  })

  it('fires onclose once when the remote process exits and rejects later sends', async () => {
    const { runtime, spawned } = setup()
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, { command: 'node' })
    let closes = 0
    transport.onclose = () => { closes += 1 }
    await transport.start()

    spawned[0]!.finish(0)
    await vi.waitFor(() => expect(closes).toBe(1))
    await expect(transport.send({ jsonrpc: '2.0', id: 2, method: 'ping' })).rejects.toThrow(/closed/)
    expect(closes).toBe(1)
  })

  it('close terminates once and is idempotent', async () => {
    const { runtime, spawned } = setup()
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, { command: 'node' })
    let closes = 0
    transport.onclose = () => { closes += 1 }
    await transport.start()
    await transport.close()
    expect(spawned[0]!.terminated).toBe(1)
    await transport.close()
    expect(spawned[0]!.terminated).toBe(1)
    expect(closes).toBe(1)
    await expect(transport.send({ jsonrpc: '2.0', id: 3, method: 'ping' })).rejects.toThrow(/closed/)
  })

  it('rejects send() before start()', async () => {
    const { runtime } = setup()
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, { command: 'node' })
    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' })).rejects.toThrow(/start/)
  })

  it('rejects start() and reports onerror when spawn fails synchronously', async () => {
    const { runtime, failNext } = setup()
    failNext(new Error('spawn boom'))
    const errors: Error[] = []
    const transport = createSshStdioTransport({ subprocess: runtime, root: '/srv/app' }, { command: 'missing' })
    transport.onerror = error => errors.push(error)
    await expect(transport.start()).rejects.toThrow('spawn boom')
    expect(errors.map(error => error.message)).toEqual(['spawn boom'])
  })
})
