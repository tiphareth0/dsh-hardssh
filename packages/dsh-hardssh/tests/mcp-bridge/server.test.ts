import { afterEach, describe, expect, it, vi } from 'vitest'
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import WebSocket from 'ws'
import type {
  McpBridgeEngine,
  McpBridgeServer,
  McpBridgeSession,
  McpBridgeServerOptions,
} from '../../src/mcp-bridge/server.ts'
import { McpBridgeServer as ServerClass, startMcpBridgeServer } from '../../src/mcp-bridge/index.ts'

class FakeSession {
  onData?: (data: Buffer) => void
  onErrData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  readonly stdin = new PassThrough()
  readonly signals: string[] = []
  closed = false

  signal(name: string): void {
    this.signals.push(name)
  }

  close(): void {
    this.closed = true
  }

  emitData(data: string | Buffer): void {
    this.onData?.(Buffer.isBuffer(data) ? data : Buffer.from(data))
  }

  emitError(data: string): void {
    this.onErrData?.(Buffer.from(data))
  }

  exit(code: number | null, error?: string): void {
    this.onExit?.(code, error)
  }
}

function createEngine() {
  const calls: Array<{ alias: string; command: string }> = []
  const sessions: FakeSession[] = []
  let failure: Error | undefined
  let gate: Promise<void> | undefined
  const engine: McpBridgeEngine = {
    async openExec(alias: string, command: string): Promise<McpBridgeSession> {
      calls.push({ alias, command })
      if (gate !== undefined) await gate
      if (failure !== undefined) {
        const error = failure
        failure = undefined
        throw error
      }
      const session = new FakeSession()
      sessions.push(session)
      return session
    },
  }
  return {
    engine,
    calls,
    sessions,
    failNext(error: Error) { failure = error },
    setGate(promise: Promise<void> | undefined) { gate = promise },
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

interface TestMessage {
  data: Buffer
  isBinary: boolean
}

interface TestClient {
  ws: WebSocket
  waitFor(predicate: (message: TestMessage) => boolean, timeoutMs?: number): Promise<TestMessage>
  waitClosed(timeoutMs?: number): Promise<{ code: number; reason: string }>
}

function connectClient(url: string, token: string | null): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (token !== null) headers.Authorization = `Bearer ${token}`
    const ws = new WebSocket(url, { headers })
    const queue: TestMessage[] = []
    const waiters: Array<() => void> = []
    let closedInfo: { code: number; reason: string } | undefined
    const closedWaiters: Array<() => void> = []
    let opened = false

    ws.on('message', (data, isBinary) => {
      const buffer = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer)
      queue.push({ data: buffer, isBinary })
      for (const wake of waiters.splice(0)) wake()
    })
    ws.on('close', (code, reason) => {
      closedInfo = { code, reason: reason.toString() }
      for (const wake of closedWaiters.splice(0)) wake()
    })
    ws.on('error', (error) => {
      if (!opened) reject(error)
    })
    ws.on('open', () => {
      opened = true
      resolve({
        ws,
        async waitFor(predicate, timeoutMs = 3000) {
          const deadline = Date.now() + timeoutMs
          while (true) {
            const index = queue.findIndex(predicate)
            if (index >= 0) return queue.splice(index, 1)[0]!
            const remaining = deadline - Date.now()
            if (remaining <= 0) throw new Error('timed out waiting for bridge message')
            await new Promise<void>((resolveWait, rejectWait) => {
              let settled = false
              let timer: NodeJS.Timeout
              const wake = (): void => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                resolveWait()
              }
              timer = setTimeout(() => {
                if (settled) return
                settled = true
                const indexOfWake = waiters.indexOf(wake)
                if (indexOfWake >= 0) waiters.splice(indexOfWake, 1)
                rejectWait(new Error('timed out waiting for bridge message'))
              }, remaining)
              waiters.push(wake)
            })
          }
        },
        async waitClosed(timeoutMs = 3000) {
          if (closedInfo !== undefined) return closedInfo
          await new Promise<void>((resolveClose, rejectClose) => {
            let settled = false
            let timer: NodeJS.Timeout
            const wake = (): void => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              resolveClose()
            }
            timer = setTimeout(() => {
              if (settled) return
              settled = true
              const indexOfWake = closedWaiters.indexOf(wake)
              if (indexOfWake >= 0) closedWaiters.splice(indexOfWake, 1)
              rejectClose(new Error('timed out waiting for socket close'))
            }, timeoutMs)
            closedWaiters.push(wake)
          })
          return closedInfo!
        },
      })
    })
  })
}

async function waitJson(
  client: TestClient,
  predicate: (message: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const message = await client.waitFor((candidate) => {
    if (candidate.isBinary) return false
    const parsed = JSON.parse(candidate.data.toString('utf8')) as Record<string, unknown>
    return predicate(parsed)
  })
  return JSON.parse(message.data.toString('utf8')) as Record<string, unknown>
}

function expectUnauthorized(url: string, token: string | null): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (token !== null) headers.Authorization = `Bearer ${token}`
    const ws = new WebSocket(url, { headers })
    let resolved = false
    ws.once('unexpected-response', (_request, response) => {
      resolved = true
      const status = response.statusCode
      response.resume()
      resolve(status)
    })
    ws.once('open', () => {
      resolved = true
      reject(new Error('invalid credentials unexpectedly opened the bridge'))
    })
    ws.on('error', (error) => {
      if (!resolved) reject(error)
    })
  })
}

const servers: McpBridgeServer[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function startBridge(
  engine: McpBridgeEngine,
  options: Partial<McpBridgeServerOptions> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hardssh-mcp-server-'))
  tempDirs.push(dir)
  const descriptorPath = join(dir, 'state', 'hardssh-mcp-bridge.json')
  const token = options.token ?? 'test-token'
  const server = await startMcpBridgeServer({
    engine,
    token,
    port: 0,
    descriptorPath,
    ...options,
  })
  servers.push(server)
  return { dir, descriptorPath, server, token }
}

describe('McpBridgeServer', () => {
  it('writes a 0600 descriptor with url/token/pid and removes it on close', async () => {
    const fake = createEngine()
    const { server, descriptorPath, token, dir } = await startBridge(fake.engine, { token: 'descriptor-token' })
    expect(server).toBeInstanceOf(ServerClass)
    expect(server.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
    expect(server.port).toBeGreaterThan(0)

    const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8')) as Record<string, unknown>
    expect(descriptor).toEqual({ url: server.url, token, pid: process.pid })
    if (process.platform !== 'win32') {
      expect((await stat(descriptorPath)).mode & 0o777).toBe(0o600)
      expect((await stat(join(dir, 'state'))).mode & 0o777).toBe(0o700)
    }

    await server.close()
    await expect(access(descriptorPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await server.close()
  })

  it('rejects missing and invalid bearer tokens with HTTP 401', async () => {
    const fake = createEngine()
    const { server, token } = await startBridge(fake.engine, { token: 'right-token' })
    await expect(expectUnauthorized(server.url, 'wrong-token')).resolves.toBe(401)
    await expect(expectUnauthorized(server.url, null)).resolves.toBe(401)
    expect(fake.calls).toHaveLength(0)

    // A valid token still works after the rejected attempts.
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({ alias: 'prod', argv: ['node'] }))
    await waitJson(client, message => message.type === 'ready')
    expect(fake.calls).toHaveLength(1)
    client.ws.close()
  })

  it('opens the remote command and bridges stdin/stdout/stderr bytes', async () => {
    const fake = createEngine()
    const { server, token } = await startBridge(fake.engine, { token: 'secret-token' })
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({
      alias: 'prod',
      cwd: '/srv/app',
      argv: ['node', 'mcp-server.js', '--stdio'],
      env: { FOO: 'bar', GREETING: 'a b' },
    }))
    await waitJson(client, message => message.type === 'ready')
    expect(fake.calls).toEqual([{
      alias: 'prod',
      command: "cd -- '/srv/app' && exec env 'FOO=bar' 'GREETING=a b' -- 'node' 'mcp-server.js' '--stdio'",
    }])
    const session = fake.sessions[0]!
    const input: Buffer[] = []
    session.stdin.on('data', (chunk: Buffer) => { input.push(Buffer.from(chunk)) })

    const stdout = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"ok"}\n', 'utf8')
    session.emitData(stdout)
    const binary = await client.waitFor(message => message.isBinary)
    expect(binary.data.equals(stdout)).toBe(true)

    client.ws.send(Buffer.from('{"jsonrpc":"2.0","method":"ping"}\n'), { binary: true })
    await vi.waitFor(() => {
      expect(Buffer.concat(input).toString('utf8')).toContain('"method":"ping"')
    })

    client.ws.send(JSON.stringify({ type: 'stdin', data: Buffer.from('hello').toString('base64') }))
    await vi.waitFor(() => {
      expect(Buffer.concat(input).toString('utf8')).toContain('hello')
    })

    session.emitError('warning\n')
    const stderrMessage = await waitJson(client, message => message.type === 'stderr')
    expect(Buffer.from(stderrMessage.data as string, 'base64').toString('utf8')).toBe('warning\n')

    client.ws.close(1000)
    await vi.waitFor(() => {
      expect(session.signals).toEqual(['TERM', 'KILL'])
      expect(session.closed).toBe(true)
    })
  })

  it('kills the remote process when the client socket closes', async () => {
    const fake = createEngine()
    const { server, token } = await startBridge(fake.engine)
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({ alias: 'prod', argv: ['node'] }))
    await waitJson(client, message => message.type === 'ready')
    const session = fake.sessions[0]!
    client.ws.close(1000)
    await vi.waitFor(() => {
      expect(session.signals).toEqual(['TERM', 'KILL'])
      expect(session.closed).toBe(true)
    })
  })

  it('forwards remote exit as an exit frame and closes the socket', async () => {
    const fake = createEngine()
    const { server, token } = await startBridge(fake.engine)
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({ alias: 'prod', argv: ['node'] }))
    await waitJson(client, message => message.type === 'ready')
    const session = fake.sessions[0]!

    session.exit(0)
    await expect(waitJson(client, message => message.type === 'exit')).resolves.toEqual({ type: 'exit', code: 0 })
    const closed = await client.waitClosed()
    expect(closed.code).toBe(1000)
    await vi.waitFor(() => expect(session.closed).toBe(true))
    expect(session.signals).toEqual([])
  })

  it('sends an error frame and closes with 1011 when openExec rejects', async () => {
    const fake = createEngine()
    fake.failNext(new Error('remote exec failed'))
    const { server, token } = await startBridge(fake.engine)
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({ alias: 'prod', argv: ['node'] }))
    const errorMessage = await waitJson(client, message => message.type === 'error')
    expect(errorMessage.message).toContain('remote exec failed')
    const closed = await client.waitClosed()
    expect(closed.code).toBe(1011)
  })

  it('rejects malformed first messages and binary-first connections with 1008', async () => {
    const fake = createEngine()
    const { server, token } = await startBridge(fake.engine)

    const malformed = await connectClient(server.url, token)
    malformed.ws.send(JSON.stringify({ alias: '', argv: [] }))
    const malformedError = await waitJson(malformed, message => message.type === 'error')
    expect(String(malformedError.message)).toContain('alias')
    expect((await malformed.waitClosed()).code).toBe(1008)

    const binaryFirst = await connectClient(server.url, token)
    binaryFirst.ws.send(Buffer.from('binary'), { binary: true })
    await waitJson(binaryFirst, message => message.type === 'error')
    expect((await binaryFirst.waitClosed()).code).toBe(1008)
    expect(fake.calls).toHaveLength(0)
  })

  it('buffers input that arrives while openExec is still pending', async () => {
    const fake = createEngine()
    const gate = deferred()
    fake.setGate(gate.promise)
    const { server, token } = await startBridge(fake.engine)
    const client = await connectClient(server.url, token)
    client.ws.send(JSON.stringify({ alias: 'prod', argv: ['node'] }))
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    client.ws.send(Buffer.from('early-input'), { binary: true })
    await new Promise(resolve => setTimeout(resolve, 20))

    gate.resolve()
    await waitJson(client, message => message.type === 'ready')
    const session = fake.sessions[0]!
    const received: Buffer[] = []
    session.stdin.on('data', (chunk: Buffer) => { received.push(Buffer.from(chunk)) })
    await vi.waitFor(() => {
      expect(Buffer.concat(received).toString('utf8')).toBe('early-input')
    })
  })
})
