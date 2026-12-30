import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  startMcpBridgeServer,
  type McpBridgeServer,
  type McpBridgeSession,
} from '../../src/mcp-bridge/index.ts'

const scriptPath = fileURLToPath(new URL('../../scripts/mcp-bridge.mjs', import.meta.url))

class EchoSession implements McpBridgeSession {
  onData?: (data: Buffer) => void
  onErrData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  readonly stdin = new PassThrough()
  closed = false

  constructor() {
    // Echo remote stdin back as stdout; the server copies stdout to the client.
    this.stdin.on('data', (chunk: Buffer) => { this.onData?.(Buffer.from(chunk)) })
  }

  signal(): void {}

  close(): void {
    this.closed = true
  }
}

const servers: McpBridgeServer[] = []
const dirs: string[] = []
const children: ChildProcessWithoutNullStreams[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  for (const server of servers.splice(0)) await server.close().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs = 8000): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode)
      return
    }
    const timer = setTimeout(() => { reject(new Error('timed out waiting for bridge CLI to exit')) }, timeoutMs)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

describe('dsh-hardssh-mcp-bridge CLI', () => {
  it('reads the descriptor, runs the remote command via the bridge, and echoes stdin/stdout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-hardssh-mcp-cli-'))
    dirs.push(dir)
    const calls: Array<{ alias: string; command: string }> = []
    const sessions: EchoSession[] = []
    const engine = {
      async openExec(alias: string, command: string): Promise<McpBridgeSession> {
        calls.push({ alias, command })
        const session = new EchoSession()
        sessions.push(session)
        return session
      },
    }
    const server = await startMcpBridgeServer({
      engine,
      token: 'cli-token',
      port: 0,
      descriptorPath: join(dir, 'hardssh-mcp-bridge.json'),
    })
    servers.push(server)

    const child = spawn(process.execPath, [
      scriptPath,
      '--host', 'prod',
      '--cwd', '/srv/app',
      '--descriptor', join(dir, 'hardssh-mcp-bridge.json'),
      '--',
      'node', 'mcp-server.js',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(child)

    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => { stdout.push(Buffer.from(chunk)) })
    child.stderr.on('data', (chunk: Buffer) => { stderr.push(Buffer.from(chunk)) })

    const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }
    child.stdin.write(`${JSON.stringify(request)}\n`)

    await vi.waitFor(() => {
      expect(Buffer.concat(stdout).toString('utf8')).toContain(JSON.stringify(request))
    }, { timeout: 5000 })
    expect(calls).toEqual([{
      alias: 'prod',
      command: "cd -- '/srv/app' && exec 'node' 'mcp-server.js'",
    }])
    expect(sessions).toHaveLength(1)

    // A second JSON-RPC message proves the stdio bridge stays bidirectional.
    await new Promise(resolve => setTimeout(resolve, 20))
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' }
    child.stdin.write(`${JSON.stringify(notification)}\n`)
    await vi.waitFor(() => {
      expect(Buffer.concat(stdout).toString('utf8')).toContain(JSON.stringify(notification))
    }, { timeout: 5000 })

    child.stdin.end()
    await expect(waitForExit(child)).resolves.toBe(0)
    expect(Buffer.concat(stderr).toString('utf8')).toBe('')
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true))
  })
})
