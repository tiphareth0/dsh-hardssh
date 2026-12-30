import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadExecHostDaemon, parseNodeVersion } from '../../src/exec-host-bridge/daemon-loader.ts'
import {
  buildDaemonLaunchCommand,
  createExecHostTransport,
  EXEC_HOST_SSH_COPY_FAILED,
  EXEC_HOST_SSH_NODE_NOT_FOUND,
  type ExecHostSshEngine,
} from '../../src/exec-host-bridge/transport.ts'

const BANNER = '// dsh-exec-host-daemon {"version":"0.4.0-rc.2","protocol":{"major":1,"minor":0},"capabilities":[],"node":"^24.22.3 || >=26.13.1"}'
const DAEMON_SOURCE = `${BANNER}\nexport const fakeDaemon = true\n`

class FakeExecSession {
  stdin = new PassThrough()
  onData: ((data: Buffer) => void) | undefined
  onErrData: ((data: Buffer) => void) | undefined
  onExit: ((code: number | null, error?: string) => void) | undefined
  readonly sent: string[] = []
  closed = false

  constructor(readonly alias: string, readonly command: string) {
    this.stdin.on('data', (chunk: Buffer | string) => {
      this.sent.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
  }

  emitData(text: string): void {
    this.onData?.(Buffer.from(text))
  }

  emitError(text: string): void {
    this.onErrData?.(Buffer.from(text))
  }

  emitExit(code: number | null, error?: string): void {
    this.onExit?.(code, error)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emitExit(null)
  }

  signal(): void {
    // no PTY / signals on the fake
  }
}

type ExecFakeResult = {
  success: boolean
  exitCode: number | null
  stdout: string
  stderr: string
}

class FakeEngine implements ExecHostSshEngine {
  readonly commands: string[] = []
  readonly uploads: Array<{ alias: string; localPath: string; remotePath: string; recursive: boolean }> = []
  readonly downloads: Array<{ alias: string; remotePath: string; localPath: string }> = []
  readonly opens: FakeExecSession[] = []
  readonly remoteFiles = new Map<string, string>()
  home = '/home/dev'
  nodeResult: ExecFakeResult = { success: true, exitCode: 0, stdout: 'v24.22.3\n', stderr: '' }
  execError: Error | undefined
  openExecError: Error | undefined
  downloadProgress: { transferred: number } = { transferred: 42 }
  lastSession: FakeExecSession | undefined

  async exec(alias: string, command: string): Promise<ExecFakeResult> {
    this.commands.push(command)
    if (this.execError !== undefined) throw this.execError
    if (command === 'node -v') return this.nodeResult
    if (command.includes('$HOME')) {
      return { success: true, exitCode: 0, stdout: this.home, stderr: '' }
    }
    if (command.startsWith('getent')) {
      return { success: true, exitCode: 0, stdout: '', stderr: '' }
    }
    return { success: false, exitCode: 127, stdout: '', stderr: `unsupported command on ${alias}: ${command}` }
  }

  async upload(alias: string, localPath: string, remotePath: string, recursive: boolean): Promise<{ bytes: number; files: number }> {
    this.uploads.push({ alias, localPath, remotePath, recursive })
    if (!existsSync(localPath)) {
      // copy() tests pass synthetic local paths; those are not daemon uploads.
      return { bytes: 0, files: 0 }
    }
    const content = readFileSync(localPath, 'utf8')
    this.remoteFiles.set(remotePath, content)
    return { bytes: Buffer.byteLength(content), files: 1 }
  }

  async download(alias: string, remotePath: string, localPath: string, onProgress?: (progress: unknown) => void): Promise<{ bytes: number }> {
    this.downloads.push({ alias, remotePath, localPath })
    onProgress?.(this.downloadProgress)
    return { bytes: this.downloadProgress.transferred }
  }

  async stat(_alias: string, remotePath: string): Promise<{ type: string; size: number; mtimeMs: number; mode: number }> {
    const content = this.remoteFiles.get(remotePath)
    if (content === undefined) throw new Error(`ENOENT: ${remotePath}`)
    return { type: 'file', size: Buffer.byteLength(content), mtimeMs: 0, mode: 0o644 }
  }

  async readFile(_alias: string, remotePath: string): Promise<{ content: Buffer; size: number }> {
    const content = this.remoteFiles.get(remotePath)
    if (content === undefined) throw new Error(`ENOENT: ${remotePath}`)
    return { content: Buffer.from(content), size: Buffer.byteLength(content) }
  }

  async openExec(alias: string, command: string): Promise<FakeExecSession> {
    this.commands.push(command)
    if (this.openExecError !== undefined) throw this.openExecError
    const session = new FakeExecSession(alias, command)
    this.opens.push(session)
    this.lastSession = session
    return session
  }
}

let dir: string
let engine: FakeEngine
let daemon: Extract<Awaited<ReturnType<typeof loadExecHostDaemon>>, { available: true }>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hardssh-transport-test-'))
  const file = join(dir, 'daemon.js')
  writeFileSync(file, DAEMON_SOURCE)
  const loaded = await loadExecHostDaemon({ daemonPath: file })
  if (!loaded.available) throw new Error(`fixture daemon failed to load: ${loaded.reason}`)
  daemon = loaded
  engine = new FakeEngine()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function remoteDaemonPath(): string {
  return `/home/dev/.cache/dsh-hardssh/exec-host-daemon-${daemon.digest.slice(0, 12)}.mjs`
}

describe('node version probe', () => {
  it('parses node -v output', () => {
    expect(parseNodeVersion('v24.22.3\n')).toBe('v24.22.3')
    expect(parseNodeVersion('command not found')).toBeUndefined()
  })

  it('rejects a host without Node.js with EXEC_HOST_SSH_NODE_NOT_FOUND and never launches/upload', async () => {
    engine.nodeResult = { success: false, exitCode: 127, stdout: '', stderr: 'node: command not found' }
    const capabilities: unknown[][] = []
    const transport = createExecHostTransport({
      engine,
      alias: 'dev',
      daemon,
      onNodeCapability: (...args) => capabilities.push(args),
    })

    await expect(transport.open({})).rejects.toMatchObject({ code: EXEC_HOST_SSH_NODE_NOT_FOUND })
    expect(engine.commands[0]).toBe('node -v')
    expect(engine.uploads).toHaveLength(0)
    expect(engine.opens).toHaveLength(0)
    expect(capabilities).toEqual([['dev', 'unsupported', expect.objectContaining({ code: EXEC_HOST_SSH_NODE_NOT_FOUND })]])
    expect(transport.getNodeCapability()).toBe('unsupported')

    // Cached failure: the second open must not probe SSH again.
    const probes = engine.commands.filter(command => command === 'node -v').length
    await expect(transport.open({})).rejects.toMatchObject({ code: EXEC_HOST_SSH_NODE_NOT_FOUND })
    expect(engine.commands.filter(command => command === 'node -v').length).toBe(probes)
  })

  it('rejects Node.js older than the daemon banner range', async () => {
    engine.nodeResult = { success: true, exitCode: 0, stdout: 'v22.19.0\n', stderr: '' }
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    await expect(transport.probe()).rejects.toMatchObject({ code: EXEC_HOST_SSH_NODE_NOT_FOUND })
    await expect(transport.open({})).rejects.toMatchObject({ code: EXEC_HOST_SSH_NODE_NOT_FOUND })
    expect(engine.uploads).toHaveLength(0)
  })

  it('maps a rejected probe to EXEC_HOST_SSH_PROBE_FAILED with nodeMissing=false so transient SSH errors do not poison the host', async () => {
    engine.execError = new Error('ssh handshake failed')
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    await expect(transport.open({})).rejects.toMatchObject({
      code: 'EXEC_HOST_SSH_PROBE_FAILED',
      nodeMissing: false,
    })
    expect(engine.opens).toHaveLength(0)
  })
})

describe('transport.open', () => {
  it('probes, uploads the daemon and launches the verified import command', async () => {
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    const stages: string[] = []
    const channel = await transport.open({
      progress: {
        stage: stage => { stages.push(stage) },
      },
    })

    expect(stages).toEqual(['connect', 'platform', 'node'])
    expect(engine.commands[0]).toBe('node -v')
    expect(engine.uploads).toHaveLength(1)
    expect(engine.uploads[0]).toMatchObject({
      alias: 'dev',
      remotePath: remoteDaemonPath(),
      recursive: false,
    })
    expect(engine.remoteFiles.get(remoteDaemonPath())).toBe(DAEMON_SOURCE)

    const command = engine.opens[0]?.command ?? ''
    expect(command).toBe(buildDaemonLaunchCommand('node', remoteDaemonPath(), daemon.digest))
    expect(command.startsWith("exec 'node' '--input-type=module' '-e' ")).toBe(true)
    expect(command).toContain("'serve' '--stdio'")
    expect(command).toContain(daemon.digest)
    expect(channel.security).toEqual({ kind: 'authenticated-transport' })
    expect(transport.getNodeCapability()).toBe('supported')

    // Daemon stdout -> channel.input.
    const chunks: Buffer[] = []
    channel.input.on('data', chunk => chunks.push(Buffer.from(chunk)))
    engine.lastSession?.emitData('hello daemon')
    await vi.waitFor(() => expect(Buffer.concat(chunks).toString('utf8')).toBe('hello daemon'))

    // channel.output -> daemon stdin.
    channel.output.write('frame')
    await vi.waitFor(() => expect(engine.lastSession?.sent.join('')).toBe('frame'))

    // Channel ends with the remote exit reason.
    engine.lastSession?.emitExit(7)
    const ended = await channel.ended
    expect(ended).toBeInstanceOf(Error)
    expect(ended.message).toMatch(/dev/)
    expect(ended.message).toMatch(/exit code 7/)
  })

  it('skips the upload when the remote daemon already matches the SHA-256 digest', async () => {
    const first = createExecHostTransport({ engine, alias: 'dev', daemon })
    const channelOne = await first.open({})
    channelOne.close()
    expect(engine.uploads).toHaveLength(1)

    const second = createExecHostTransport({ engine, alias: 'dev', daemon })
    const channelTwo = await second.open({})
    channelTwo.close()
    expect(engine.uploads).toHaveLength(1)

    // A remote file with different content is replaced.
    engine.remoteFiles.set(remoteDaemonPath(), 'tampered')
    const third = createExecHostTransport({ engine, alias: 'dev', daemon })
    const channelThree = await third.open({})
    channelThree.close()
    expect(engine.uploads).toHaveLength(2)
  })

  it('closes the channel and reports stderr when the daemon exits', async () => {
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    const channel = await transport.open({})
    engine.lastSession?.emitError('daemon exploded')
    engine.lastSession?.emitExit(1)
    const ended = await channel.ended
    expect(ended.message).toMatch(/daemon exploded/)
    channel.close()
    await expect(channel.ended).resolves.toBeInstanceOf(Error)
  })

  it('supports injected probe/upload hooks without touching the engine', async () => {
    const uploads: Array<{ alias: string; remotePath: string; localPath: string }> = []
    const transport = createExecHostTransport({
      engine,
      alias: 'dev',
      daemon,
      probeNode: async () => 'v24.22.3',
      uploadDaemon: async (alias, remotePath, localPath) => { uploads.push({ alias, remotePath, localPath }) },
    })
    const channel = await transport.open({})
    channel.close()
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.remotePath).toBe(remoteDaemonPath())
    expect(engine.commands.filter(command => command === 'node -v')).toHaveLength(0)
    expect(engine.uploads).toHaveLength(0)
  })
})

describe('transport.copy', () => {
  it('uses engine.upload/download and reports byte progress', async () => {
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    const signal = new AbortController().signal
    const progress = vi.fn()

    await expect(transport.copy(
      { direction: 'upload', localPath: '/local/a.bin', remotePath: '/remote/a.bin' },
      { signal, onProgress: progress, maxBytesPerSecond: 1024, compression: true },
    )).resolves.toBe('copied')
    expect(engine.uploads).toHaveLength(1)
    expect(engine.uploads[0]).toMatchObject({ alias: 'dev', localPath: '/local/a.bin', remotePath: '/remote/a.bin' })

    await expect(transport.copy(
      { direction: 'download', localPath: '/local/b.bin', remotePath: '/remote/b.bin' },
      { signal, onProgress: progress },
    )).resolves.toBe('copied')
    expect(engine.downloads).toHaveLength(1)
    expect(engine.downloads[0]).toMatchObject({ alias: 'dev', localPath: '/local/b.bin', remotePath: '/remote/b.bin' })
    expect(progress).toHaveBeenCalledWith(42)
  })

  it('rejects invalid requests with EXEC_HOST_SSH_COPY_FAILED', async () => {
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    await expect(transport.copy(
      { direction: 'sideways' as 'upload', localPath: '/a', remotePath: '/b' },
      {},
    )).rejects.toMatchObject({ code: EXEC_HOST_SSH_COPY_FAILED })
    await expect(transport.copy(
      { direction: 'upload', localPath: '', remotePath: '/b' },
      {},
    )).rejects.toMatchObject({ code: EXEC_HOST_SSH_COPY_FAILED })
  })

  it('honours an aborted signal before starting a copy', async () => {
    const transport = createExecHostTransport({ engine, alias: 'dev', daemon })
    const controller = new AbortController()
    controller.abort(new Error('cancelled by test'))
    await expect(transport.copy(
      { direction: 'upload', localPath: '/a', remotePath: '/b' },
      { signal: controller.signal },
    )).rejects.toThrow(/cancelled by test/)
    expect(engine.uploads).toHaveLength(0)
  })
})
