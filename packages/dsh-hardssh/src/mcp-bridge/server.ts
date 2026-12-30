/**
 * Host-side MCP bridge endpoint.
 *
 * A loopback-only WebSocket server that accepts an authenticated open request
 * `{ alias, cwd?, argv, env? }`, starts the command on the SSH host through an
 * injected engine's `openExec`, and relays bytes:
 *
 *   client -> server : binary WebSocket frames are written to remote stdin
 *   server -> client : binary frames carry remote stdout
 *                      text frames carry control JSON:
 *                        { type: 'ready' }
 *                        { type: 'stderr', data: <base64> }
 *                        { type: 'exit', code, error? }
 *                        { type: 'error', message }
 *
 * The 32-byte bearer token and loopback URL are persisted with mode 0600 at
 * `~/.dsh/state/hardssh-mcp-bridge.json` so the CLI bridge can connect without
 * re-authenticating SSH. The descriptor is removed on close.
 *
 * @module dsh-hardssh/mcp-bridge/server
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Server as HttpServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Writable } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { shellQuote } from '../shell.ts'
import { checkCommand } from '../ssh/command-policy.ts'
import type { SshCommandPolicy } from '../ssh/protocol.ts'
import { readScrubbedRemoteEnvironment } from '../remote/environment.ts'
import type { SshEngine } from '../ssh/engine.ts'

const MAX_WS_PAYLOAD = 64 * 1024 * 1024
const MAX_PENDING_MESSAGES = 256
const MAX_PENDING_BYTES = 4 * 1024 * 1024
const DESCRIPTOR_FILE = 'hardssh-mcp-bridge.json'

export interface McpBridgeSession {
  readonly stdin: Writable
  onData?: (data: Buffer) => void
  onErrData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  signal(name: string): void
  close(): void
}

/** The narrow host-engine surface the bridge needs. */
export interface McpBridgeEngine {
  openExec(alias: string, command: string): Promise<McpBridgeSession>
  find?(alias: string): { commandPolicy?: SshCommandPolicy } | undefined
  exec?: SshEngine['exec']
}

export interface McpBridgeOpenRequest {
  readonly alias: string
  readonly cwd?: string
  readonly argv: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface McpBridgeServerOptions {
  engine: McpBridgeEngine
  /** Inject for tests; defaults to 32 random bytes (hex encoded). */
  token?: string
  /** Loopback bind host; only `127.0.0.1` and `::1` are accepted. */
  host?: string
  /** 0 picks an ephemeral port. */
  port?: number
  /** Descriptor location; `null` disables persistence. */
  descriptorPath?: string | null
  writeDescriptor?: boolean
  log?: (message: string) => void
}

type ConnectionState = 'init' | 'opening' | 'open' | 'closed'

interface PendingMessage {
  readonly data: Buffer
  readonly isBinary: boolean
}

interface BridgeConnection {
  readonly ws: WebSocket
  state: ConnectionState
  pending: PendingMessage[]
  pendingBytes: number
  closed: boolean
  exited: boolean
  session?: McpBridgeSession
}

/** Default descriptor location (`~/.dsh/state/hardssh-mcp-bridge.json`). */
export function defaultMcpBridgeDescriptorPath(home: string = homedir()): string {
  return join(home, '.dsh', 'state', DESCRIPTOR_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data as ArrayBuffer)
}

/**
 * Validate and normalize the first JSON message. Throws a descriptive Error
 * for any malformed field so the server can reply with `{ type: 'error' }`.
 */
export function parseMcpBridgeRequest(value: unknown): McpBridgeOpenRequest {
  if (!isRecord(value)) throw new Error('mcp-bridge: open request must be a JSON object')
  const alias = value.alias
  if (typeof alias !== 'string' || alias.trim().length === 0) {
    throw new Error('mcp-bridge: "alias" must be a non-empty string')
  }
  const argv = value.argv
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(item => typeof item !== 'string')) {
    throw new Error('mcp-bridge: "argv" must be a non-empty array of strings')
  }
  const command = argv[0] as string
  if (command.length === 0) throw new Error('mcp-bridge: "argv[0]" must be a non-empty string')
  const cwd = value.cwd
  if (cwd !== undefined && typeof cwd !== 'string') {
    throw new Error('mcp-bridge: "cwd" must be a string when provided')
  }
  let env: Record<string, string> | undefined
  if (value.env !== undefined) {
    if (!isRecord(value.env)) throw new Error('mcp-bridge: "env" must be an object of string values')
    env = {}
    for (const [name, entry] of Object.entries(value.env)) {
      if (typeof entry !== 'string') throw new Error(`mcp-bridge: env.${name} must be a string`)
      if (name.length === 0 || name.includes('=') || name.includes('\0') || entry.includes('\0')) {
        throw new Error(`mcp-bridge: env.${name} is not a valid environment entry`)
      }
      env[name] = entry
    }
  }
  return {
    alias,
    ...(cwd !== undefined ? { cwd } : {}),
    argv: argv as string[],
    ...(env !== undefined ? { env } : {}),
  }
}

/** Build the POSIX shell command run by `engine.openExec`. */
export function buildRemoteMcpCommand(request: McpBridgeOpenRequest): string {
  const argv = request.argv.map(argument => shellQuote(argument)).join(' ')
  const envEntries = Object.entries(request.env ?? {}).map(([name, value]) => shellQuote(`${name}=${value}`))
  // `--` separates env assignments/options from argv[0] even if argv[0] starts with `-` or contains `=`.
  const envPrefix = envEntries.length > 0 ? `env ${envEntries.join(' ')} -- ` : ''
  const cwdPrefix = request.cwd !== undefined && request.cwd.length > 0
    ? `cd -- ${shellQuote(request.cwd)} && `
    : ''
  return `${cwdPrefix}exec ${envPrefix}${argv}`
}

export class McpBridgeServer {
  readonly token: string
  private readonly engine: McpBridgeEngine
  private readonly requestedHost: string
  private readonly requestedPort: number
  private readonly log: ((message: string) => void) | undefined
  private readonly descriptorFile: string | null
  private readonly connections = new Set<BridgeConnection>()
  private httpServer: HttpServer | undefined
  private wss: WebSocketServer | undefined
  private actualPort = 0
  private started = false
  private closed = false
  private starting: Promise<this> | undefined
  private closePromise: Promise<void> | undefined

  constructor(options: McpBridgeServerOptions) {
    if (options.engine === undefined || typeof options.engine.openExec !== 'function') {
      throw new Error('McpBridgeServer requires an engine with openExec()')
    }
    this.engine = options.engine
    this.log = options.log
    const host = options.host ?? '127.0.0.1'
    if (host !== '127.0.0.1' && host !== '::1') {
      throw new Error('McpBridgeServer only binds loopback hosts (127.0.0.1 or ::1)')
    }
    this.requestedHost = host
    const port = options.port ?? 0
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('McpBridgeServer port must be an integer in 0..65535')
    }
    this.requestedPort = port
    if (options.token !== undefined && options.token.length === 0) {
      throw new Error('McpBridgeServer token must be non-empty')
    }
    this.token = options.token ?? randomBytes(32).toString('hex')
    const configuredDescriptor = options.descriptorPath === undefined
      ? defaultMcpBridgeDescriptorPath()
      : options.descriptorPath
    this.descriptorFile = options.writeDescriptor === false || configuredDescriptor === null
      ? null
      : configuredDescriptor
  }

  /** WebSocket URL clients should connect to (valid once started). */
  get url(): string {
    const host = this.requestedHost === '::1' ? '[::1]' : this.requestedHost
    return `ws://${host}:${this.actualPort}`
  }

  get port(): number {
    return this.actualPort
  }

  get descriptorPath(): string | null {
    return this.descriptorFile
  }

  /** Bind, start accepting connections, and persist the descriptor file. */
  start(): Promise<this> {
    if (this.started) return Promise.resolve(this)
    if (this.closed) return Promise.reject(new Error('McpBridgeServer has been closed'))
    this.starting ??= this.startInternal()
    return this.starting
  }

  private async startInternal(): Promise<this> {
    const httpServer = createServer((_request, response) => {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })

    httpServer.on('upgrade', (request, socket, head) => {
      if (!this.isAuthorized(request.headers.authorization)) {
        try {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        } catch {
          // peer already gone
        }
        socket.destroy()
        return
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request)
      })
    })
    wss.on('connection', (ws) => { this.acceptConnection(ws) })

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          httpServer.off('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          httpServer.off('error', onError)
          resolve()
        }
        httpServer.once('error', onError)
        httpServer.once('listening', onListening)
        httpServer.listen(this.requestedPort, this.requestedHost)
      })
    } catch (error: unknown) {
      try { wss.close() } catch { /* never listening */ }
      try { httpServer.close() } catch { /* never listening */ }
      throw error
    }
    this.httpServer = httpServer
    this.wss = wss
    const address = httpServer.address()
    if (address === null || typeof address === 'string') {
      await this.close()
      throw new Error('McpBridgeServer did not obtain a TCP address')
    }
    this.actualPort = address.port
    try {
      if (this.descriptorFile !== null) await this.writeDescriptorFile()
    } catch (error: unknown) {
      await this.close()
      throw error
    }
    this.started = true
    return this
  }

  /** Close every client/session, stop listening, and remove the descriptor. */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closed = true
    this.closePromise = this.performClose()
    return this.closePromise
  }

  private async performClose(): Promise<void> {
    for (const connection of [...this.connections]) {
      try { connection.ws.terminate() } catch { /* already closed */ }
      this.closeConnection(connection)
    }
    await this.removeDescriptorFile()
    const wss = this.wss
    this.wss = undefined
    if (wss !== undefined) {
      for (const client of wss.clients) {
        try { client.terminate() } catch { /* already closed */ }
      }
      await new Promise<void>((resolve) => {
        try { wss.close(() => { resolve() }) } catch { resolve() }
      })
    }
    const httpServer = this.httpServer
    this.httpServer = undefined
    if (httpServer !== undefined) {
      try { httpServer.closeAllConnections?.() } catch { /* best effort */ }
      await new Promise<void>((resolve) => {
        try { httpServer.close(() => { resolve() }) } catch { resolve() }
      })
    }
    this.actualPort = 0
  }

  private isAuthorized(header: string | undefined): boolean {
    if (typeof header !== 'string') return false
    const match = /^Bearer[ \t]+(.+)$/iu.exec(header.trim())
    if (match === null) return false
    const provided = Buffer.from(match[1] as string, 'utf8')
    const expected = Buffer.from(this.token, 'utf8')
    return provided.length === expected.length && timingSafeEqual(provided, expected)
  }

  private acceptConnection(ws: WebSocket): void {
    const connection: BridgeConnection = {
      ws,
      state: 'init',
      pending: [],
      pendingBytes: 0,
      closed: false,
      exited: false,
    }
    this.connections.add(connection)
    ws.on('message', (data: RawData, isBinary: boolean) => {
      this.handleMessage(connection, rawDataToBuffer(data), isBinary)
    })
    ws.on('close', () => { this.closeConnection(connection) })
    ws.on('error', () => { /* 'close' follows */ })
  }

  private handleMessage(connection: BridgeConnection, data: Buffer, isBinary: boolean): void {
    if (connection.closed || connection.state === 'closed') return
    if (connection.state === 'init') {
      if (isBinary) {
        this.failConnection(connection, 'mcp-bridge: first message must be a JSON text open request', 1008)
        return
      }
      connection.state = 'opening'
      void this.openSession(connection, data.toString('utf8'))
      return
    }
    if (connection.state === 'opening') {
      if (connection.pending.length >= MAX_PENDING_MESSAGES || connection.pendingBytes + data.length > MAX_PENDING_BYTES) {
        this.failConnection(connection, 'mcp-bridge: pre-ready message buffer limit exceeded', 1009)
        return
      }
      connection.pending.push({ data, isBinary })
      connection.pendingBytes += data.length
      return
    }
    this.dispatchOpenMessage(connection, data, isBinary)
  }

  private async openSession(connection: BridgeConnection, raw: string): Promise<void> {
    let request: McpBridgeOpenRequest
    try {
      request = parseMcpBridgeRequest(JSON.parse(raw) as unknown)
    } catch (error: unknown) {
      this.failConnection(connection, messageOf(error), 1008)
      return
    }
    try {
      // Enforce per-host commandPolicy on MCP commands just like bash/ssh_exec.
      const policy = typeof this.engine.find === 'function' ? this.engine.find(request.alias)?.commandPolicy : undefined
      if (policy !== undefined) {
        const program = request.argv[0] ?? ''
        const base = program.split(/[\\/]/).pop() ?? program
        const denial = checkCommand(request.alias, base, policy) ?? checkCommand(request.alias, request.argv.join(' '), policy)
        if (denial !== undefined) {
          this.failConnection(connection, denial, 1008)
          return
        }
      }
      // Inherit cached remote login PATH when the caller didn't override PATH
      // so uvx/node/conda-installed MCP servers are found.
      let effectiveRequest = request
      if (request.env?.PATH === undefined && typeof this.engine.exec === 'function') {
        try {
          const remoteEnv = await readScrubbedRemoteEnvironment(this.engine as SshEngine, request.alias)
          const remotePath = remoteEnv.get('PATH')
          if (remotePath !== undefined && remotePath !== '') {
            effectiveRequest = { ...request, env: { ...(request.env ?? {}), PATH: remotePath } }
          }
        } catch {
          // Best-effort: proceed with the server's default non-interactive PATH.
        }
      }
      const command = buildRemoteMcpCommand(effectiveRequest)
      const session = await this.engine.openExec(request.alias, command)
      if (connection.closed || connection.state === 'closed') {
        this.killSession(session)
        return
      }
      connection.session = session
      session.onData = (data: Buffer) => {
        if (!connection.closed) this.sendBinary(connection.ws, Buffer.from(data))
      }
      session.onErrData = (data: Buffer) => {
        if (!connection.closed) {
          this.sendJson(connection.ws, { type: 'stderr', data: Buffer.from(data).toString('base64') })
        }
      }
      session.onExit = (code: number | null, error?: string) => {
        if (connection.closed) return
        connection.exited = true
        this.sendJson(connection.ws, {
          type: 'exit',
          code,
          ...(error !== undefined ? { error } : {}),
        })
        try { connection.ws.close(1000) } catch { /* already closing */ }
      }
      connection.state = 'open'
      this.sendJson(connection.ws, { type: 'ready' })
      const pending = connection.pending
      connection.pending = []
      connection.pendingBytes = 0
      for (const item of pending) {
        if (connection.closed || connection.state !== 'open') break
        this.dispatchOpenMessage(connection, item.data, item.isBinary)
      }
    } catch (error: unknown) {
      this.failConnection(connection, messageOf(error), 1011)
    }
  }

  private dispatchOpenMessage(connection: BridgeConnection, data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      this.writeToSession(connection, data)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    if (parsed.type === 'stdin' && typeof parsed.data === 'string') {
      this.writeToSession(connection, Buffer.from(parsed.data, 'base64'))
    } else if (parsed.type === 'stdin-end') {
      // Half-close remote stdin so the MCP server can flush its final response
      // before exiting (do NOT kill the session immediately).
      try { connection.session?.stdin.end() } catch { /* channel gone */ }
    } else if (parsed.type === 'signal' && typeof parsed.signal === 'string') {
      try { connection.session?.signal(parsed.signal) } catch { /* channel gone */ }
    } else if (parsed.type === 'close') {
      try { connection.ws.close(1000) } catch { /* already closing */ }
    }
  }

  private writeToSession(connection: BridgeConnection, chunk: Buffer): void {
    const session = connection.session
    if (session === undefined) {
      connection.pending.push({ data: chunk, isBinary: true })
      return
    }
    try {
      session.stdin.write(chunk, (error?: Error | null) => {
        if (error !== undefined && error !== null) this.log?.(`mcp-bridge: stdin write failed: ${error.message}`)
      })
    } catch (error: unknown) {
      this.log?.(`mcp-bridge: stdin write failed: ${messageOf(error)}`)
    }
  }

  private sendBinary(ws: WebSocket, data: Buffer): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try { ws.send(data, { binary: true }) } catch (error: unknown) { this.log?.(`mcp-bridge: send failed: ${messageOf(error)}`) }
  }

  private sendJson(ws: WebSocket, value: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try { ws.send(JSON.stringify(value)) } catch (error: unknown) { this.log?.(`mcp-bridge: send failed: ${messageOf(error)}`) }
  }

  private failConnection(connection: BridgeConnection, message: string, closeCode: number): void {
    if (connection.closed || connection.state === 'closed') return
    connection.state = 'closed'
    this.sendJson(connection.ws, { type: 'error', message })
    try { connection.ws.close(closeCode) } catch { /* already closing */ }
  }

  private closeConnection(connection: BridgeConnection): void {
    if (connection.closed) return
    connection.closed = true
    connection.state = 'closed'
    this.connections.delete(connection)
    connection.pending = []
    const session = connection.session
    connection.session = undefined
    if (session === undefined) return
    if (connection.exited) {
      try { session.close() } catch { /* channel gone */ }
    } else {
      this.killSession(session)
    }
  }

  private killSession(session: McpBridgeSession): void {
    for (const signal of ['TERM', 'KILL'] as const) {
      try { session.signal(signal) } catch { /* channel gone */ }
    }
    try { session.close() } catch { /* channel gone */ }
  }

  private async writeDescriptorFile(): Promise<void> {
    const path = this.descriptorFile
    if (path === null) return
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const body = `${JSON.stringify({ url: this.url, token: this.token, pid: process.pid })}\n`
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
      await chmod(temporary, 0o600)
      await rename(temporary, path)
    } catch (error: unknown) {
      try { await unlink(temporary) } catch { /* nothing to clean */ }
      throw error
    }
  }

  private async removeDescriptorFile(): Promise<void> {
    const path = this.descriptorFile
    if (path === null) return
    try {
      const raw = await readFile(path, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!isRecord(parsed) || parsed.token !== this.token || parsed.pid !== process.pid) return
      await unlink(path)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log?.(`mcp-bridge: could not remove descriptor: ${messageOf(error)}`)
      }
    }
  }
}

/** Convenience wrapper: construct and start a bridge server. */
export async function startMcpBridgeServer(options: McpBridgeServerOptions): Promise<McpBridgeServer> {
  return new McpBridgeServer(options).start()
}
