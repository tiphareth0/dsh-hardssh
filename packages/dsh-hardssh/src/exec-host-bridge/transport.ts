/**
 * Official `ExecHostTransport` implementation over HardSSH's `SshEngine`.
 *
 * Probes remote Node.js (consulting cached remote login PATH), atomically
 * uploads the verified daemon bundle with `0700`/`0600` permissions, verifies
 * its SHA-256 on launch, and bridges stdio/SFTP copy without ever downloading
 * a Node runtime.
 *
 * @module dsh-hardssh/exec-host-bridge/transport
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile as readLocalFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { shellQuote } from '../shell.ts'
import { readScrubbedRemoteEnvironment } from '../remote/environment.ts'
import type { SshEngine } from '../ssh/engine.ts'
import {
  errorMessage,
  isRecord,
  parseDaemonBanner,
  parseNodeVersion,
  satisfiesNodeRange,
  sha256Hex,
  type LoadedExecHostDaemon,
} from './daemon-loader.ts'

export { parseNodeVersion, satisfiesNodeRange } from './daemon-loader.ts'

export const EXEC_HOST_SSH_NODE_NOT_FOUND = 'EXEC_HOST_SSH_NODE_NOT_FOUND' as const
export const EXEC_HOST_SSH_DAEMON_UNAVAILABLE = 'EXEC_HOST_SSH_DAEMON_UNAVAILABLE' as const
export const EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED = 'EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED' as const
export const EXEC_HOST_SSH_DAEMON_START_FAILED = 'EXEC_HOST_SSH_DAEMON_START_FAILED' as const
export const EXEC_HOST_SSH_COPY_FAILED = 'EXEC_HOST_SSH_COPY_FAILED' as const

export type NodeCapability = 'unknown' | 'supported' | 'unsupported'

export interface ExecHostBridgeErrorDetails {
  cause?: unknown
  nodeMissing?: boolean
  nodeVersion?: string
  range?: string
}

export class ExecHostBridgeError extends Error {
  readonly code: string
  readonly nodeMissing: boolean
  readonly nodeVersion?: string
  readonly range?: string

  constructor(code: string, message: string, details: ExecHostBridgeErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ExecHostBridgeError'
    this.code = code
    this.nodeMissing = details.nodeMissing ?? (code === EXEC_HOST_SSH_NODE_NOT_FOUND)
    this.nodeVersion = details.nodeVersion
    this.range = details.range
  }
}

export function isExecHostNodeNotFoundError(error: unknown, depth = 0): boolean {
  if (depth > 8 || error === null || error === undefined) return false
  if (error instanceof ExecHostBridgeError) return error.code === EXEC_HOST_SSH_NODE_NOT_FOUND && error.nodeMissing
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; nodeMissing?: unknown; cause?: unknown }
    if (rec.code === EXEC_HOST_SSH_NODE_NOT_FOUND) return rec.nodeMissing !== false
    if (rec.nodeMissing === true) return true
    if (rec.cause !== undefined) return isExecHostNodeNotFoundError(rec.cause, depth + 1)
  }
  return false
}

export interface SshExecResultLike {
  success?: boolean
  exitCode?: number | null
  stdout?: string
  stderr?: string
  error?: string
}

export interface ExecHostExecSessionLike {
  readonly stdin: Writable
  onData?: (data: Buffer) => void
  onErrData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  close(): void
}

export interface ExecHostSshEngine {
  exec(alias: string, command: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<SshExecResultLike>
  openExec(alias: string, command: string): Promise<ExecHostExecSessionLike>
  upload(alias: string, localPath: string, remotePath: string, recursive: boolean, onProgress?: (p: unknown) => void, signal?: AbortSignal): Promise<unknown>
  download?(alias: string, remotePath: string, localPath: string, onProgress?: (p: unknown) => void, signal?: AbortSignal): Promise<unknown>
  stat?(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type?: string; size?: number } | undefined>
  readFile?(alias: string, remotePath: string, maxBytes?: number, signal?: AbortSignal): Promise<{ content: Buffer } | Buffer | Uint8Array>
  rename?(alias: string, fromPath: string, toPath: string, signal?: AbortSignal): Promise<void>
  rm?(alias: string, remotePath: string, recursive?: boolean, signal?: AbortSignal): Promise<void>
  list?(): ReadonlyArray<{ alias: string }>
}

export interface ExecHostTransportOpenContext {
  signal?: AbortSignal
  killGraceMs?: number
  progress?: { stage?(s: string): void; log?(l: string, m: string): void }
}

export interface ExecHostChannel {
  readonly input: Readable
  readonly output: Writable
  readonly security: { kind: 'authenticated-transport' }
  readonly ended: Promise<Error>
  close(): void
}

export interface ExecHostCopyRequest {
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
}

export interface ExecHostCopyOptions {
  signal?: AbortSignal
  onProgress?: (bytes: number) => void
}

export interface ExecHostTransport {
  open(context?: ExecHostTransportOpenContext): Promise<ExecHostChannel>
  copy?(request: ExecHostCopyRequest, options?: ExecHostCopyOptions): Promise<'copied' | 'unsupported'>
}

export interface ExecHostBridgeTransport extends ExecHostTransport {
  readonly alias: string
  probe(signal?: AbortSignal): Promise<NodeProbeResult>
  getNodeCapability(): NodeCapability
  resetNodeProbe(): void
}

export interface NodeProbeResult {
  alias: string
  version: string
  range: string
  satisfied: boolean
  nodePath: string
}

export type ExecHostDaemonInput = LoadedExecHostDaemon | {
  source: string
  digest?: string
  node?: string
  banner?: { node: string }
  path?: string
  daemonPath?: string
}

export interface ExecHostTransportOptions {
  engine: ExecHostSshEngine
  alias: string
  daemon: ExecHostDaemonInput
  remoteHome?: string
  remoteCacheDir?: string
  remoteDaemonPath?: string
  localDaemonPath?: string
  nodeCommand?: string
  nodePath?: string
  verifyUpload?: boolean
  probeNode?: (alias: string, range: string, signal?: AbortSignal) => Promise<NodeProbeResult | string | boolean | void>
  resolveRemoteHome?: (alias: string, signal?: AbortSignal) => Promise<string>
  uploadDaemon?: (alias: string, remotePath: string, localPath: string, signal?: AbortSignal) => Promise<void>
  onNodeCapability?: (alias: string, capability: NodeCapability, error?: ExecHostBridgeError) => void
  logger?: { info?(m: string): void; warn?(m: string): void; error?(m: string): void; debug?(m: string): void }
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? Object.assign(new Error('Operation aborted'), { name: 'AbortError' })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortReason(signal)
}

function runExec(engine: ExecHostSshEngine, alias: string, command: string, signal?: AbortSignal): Promise<SshExecResultLike> {
  return signal === undefined ? engine.exec(alias, command) : engine.exec(alias, command, { signal, timeoutMs: 30_000 })
}

function nodeNotFoundError(alias: string, message: string, details: ExecHostBridgeErrorDetails = {}): ExecHostBridgeError {
  return new ExecHostBridgeError(EXEC_HOST_SSH_NODE_NOT_FOUND, message, { ...details, nodeMissing: details.nodeMissing ?? true })
}

export async function probeRemoteNode(
  engine: ExecHostSshEngine,
  alias: string,
  range: string,
  options: { signal?: AbortSignal; command?: string; nodePath?: string } = {},
): Promise<NodeProbeResult> {
  const { signal } = options
  throwIfAborted(signal)
  let resolvedNodePath = options.nodePath ?? 'node'
  let command = options.command
  if (command === undefined) {
    let envPath: string | undefined
    if (typeof (engine as Partial<SshEngine>).find === 'function') {
      try { envPath = (await readScrubbedRemoteEnvironment(engine as unknown as SshEngine, alias)).get('PATH') } catch { /* fall back */ }
    }
    if (envPath && resolvedNodePath === 'node') {
      try {
        const located = await runExec(engine, alias, `PATH=${shellQuote(envPath)} command -v node`, signal)
        const candidate = (located?.stdout ?? '').trim().split('\n')[0]?.trim() ?? ''
        if (located?.success !== false && candidate.startsWith('/')) resolvedNodePath = candidate
      } catch { /* fall through to bare node */ }
    }
    command = resolvedNodePath === 'node' ? 'node -v' : `${shellQuote(resolvedNodePath)} -v`
  }

  let result: SshExecResultLike
  try {
    result = await runExec(engine, alias, command, signal)
  } catch (error) {
    if (signal?.aborted === true) throw abortReason(signal)
    throw new ExecHostBridgeError(
      'EXEC_HOST_SSH_PROBE_FAILED',
      `Cannot probe Node.js on "${alias}" (${command} failed: ${errorMessage(error)}). Staying on Plane 2 for now.`,
      { cause: error, nodeMissing: false },
    )
  }

  const version = parseNodeVersion(typeof result?.stdout === 'string' ? result.stdout : '')
  if (result?.success === false || version === undefined) {
    const detail = (result?.stderr ?? result?.error ?? '').trim()
    throw nodeNotFoundError(
      alias,
      `Node.js is not available on "${alias}" (${command} failed${detail ? `: ${detail}` : ''}). No runtime download is attempted; staying on Plane 2.`,
      { nodeMissing: true },
    )
  }
  if (!satisfiesNodeRange(version, range)) {
    throw nodeNotFoundError(
      alias,
      `Node.js ${version} on "${alias}" does not satisfy the execution daemon requirement ${range}. No runtime download is attempted; staying on Plane 2.`,
      { nodeMissing: true, nodeVersion: version, range },
    )
  }
  return { alias, version, range, satisfied: true, nodePath: resolvedNodePath }
}

function normalizeDaemon(daemon: ExecHostDaemonInput) {
  if (!isRecord(daemon) || typeof daemon.source !== 'string') {
    throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, 'execution daemon source is missing')
  }
  if ((daemon as { available?: unknown }).available === false) {
    throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, 'execution daemon is unavailable')
  }
  const source = daemon.source
  const digest = typeof daemon.digest === 'string' && daemon.digest !== '' ? daemon.digest : sha256Hex(source)
  const rawRange = typeof daemon.node === 'string' ? daemon.node : daemon.banner?.node
  let nodeRange: string
  if (rawRange && rawRange.trim() !== '') {
    nodeRange = rawRange.trim()
  } else {
    try { nodeRange = parseDaemonBanner(source).node }
    catch (error) { throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, `daemon banner is invalid: ${errorMessage(error)}`, { cause: error }) }
  }
  const localPath = typeof daemon.path === 'string' ? daemon.path : typeof daemon.daemonPath === 'string' ? daemon.daemonPath : undefined
  return { source, digest, sourceBytes: Buffer.from(source, 'utf8'), nodeRange, localPath }
}

export function buildDaemonLaunchCommand(nodePath: string, daemonPath: string, digest: string): string {
  const launch = [
    "import { readFileSync } from 'node:fs';",
    "import { createHash } from 'node:crypto';",
    'const source = readFileSync(process.argv[1]);',
    `if (createHash('sha256').update(source).digest('hex') !== ${JSON.stringify(digest)}) {`,
    "  throw new Error('Execution daemon changed after upload; retry the connection.');",
    '}',
    "await import('data:text/javascript;base64,' + source.toString('base64'));",
  ].join('\n')
  return `exec ${[nodePath, '--input-type=module', '-e', launch, daemonPath, 'serve', '--stdio'].map(shellQuote).join(' ')}`
}

export function createExecHostTransport(options: ExecHostTransportOptions): ExecHostBridgeTransport {
  const { engine, alias } = options
  if (!alias) throw new Error('createExecHostTransport: alias must be a non-empty string')
  const daemon = normalizeDaemon(options.daemon)
  const { nodeRange } = daemon
  const nodeCommand = options.nodeCommand
  const nodePath = options.nodePath ?? 'node'

  let capability: NodeCapability = 'unknown'
  let cachedProbe: NodeProbeResult | undefined
  let probePromise: Promise<NodeProbeResult> | undefined
  let terminalProbeError: ExecHostBridgeError | undefined
  let resolvedHome: string | undefined

  const setCapability = (next: NodeCapability, error?: ExecHostBridgeError): void => {
    capability = next
    try { options.onNodeCapability?.(alias, next, error) } catch { /* advisory */ }
  }

  const toProbeError = (error: unknown): { error: Error; nodeMissing: boolean } => {
    if (error instanceof ExecHostBridgeError) return { error, nodeMissing: error.nodeMissing }
    if (isExecHostNodeNotFoundError(error)) {
      const explicitMissing = isRecord(error) && typeof error.nodeMissing === 'boolean' ? error.nodeMissing : true
      return { error: nodeNotFoundError(alias, errorMessage(error), { cause: error, nodeMissing: explicitMissing }), nodeMissing: explicitMissing }
    }
    return { error: error instanceof Error ? error : new Error(errorMessage(error)), nodeMissing: false }
  }

  const runNodeProbe = async (signal?: AbortSignal): Promise<NodeProbeResult> => {
    if (typeof options.probeNode === 'function') {
      const val = await options.probeNode(alias, nodeRange, signal)
      if (typeof val === 'boolean') {
        if (val) return { alias, version: 'unknown', range: nodeRange, satisfied: true, nodePath }
        throw nodeNotFoundError(alias, `Node.js probe on "${alias}" reported unavailable`)
      }
      if (typeof val === 'string') {
        const version = parseNodeVersion(val)
        if (!version || !satisfiesNodeRange(version, nodeRange)) {
          throw nodeNotFoundError(alias, `Node.js ${version ?? val} on "${alias}" does not satisfy ${nodeRange}`, { nodeVersion: version, range: nodeRange })
        }
        return { alias, version, range: nodeRange, satisfied: true, nodePath }
      }
      if (isRecord(val)) {
        const rec = val as Partial<NodeProbeResult>
        if (rec.satisfied === false) throw nodeNotFoundError(alias, `Node.js on "${alias}" does not satisfy ${nodeRange}`, { nodeVersion: rec.version, range: nodeRange })
        const version = rec.version ? parseNodeVersion(rec.version) ?? rec.version : undefined
        if (version) {
          if (!satisfiesNodeRange(version, nodeRange)) throw nodeNotFoundError(alias, `Node.js ${version} on "${alias}" does not satisfy ${nodeRange}`, { nodeVersion: version, range: nodeRange })
          return { alias, version, range: nodeRange, satisfied: true, nodePath: rec.nodePath ?? nodePath }
        }
      }
    }
    return await probeRemoteNode(engine, alias, nodeRange, { signal, command: nodeCommand, nodePath })
  }

  const probe = async (signal?: AbortSignal): Promise<NodeProbeResult> => {
    if (cachedProbe !== undefined) return cachedProbe
    if (terminalProbeError !== undefined) throw terminalProbeError
    throwIfAborted(signal)
    if (probePromise !== undefined) return await probePromise
    const pending = runNodeProbe(signal).then(
      (result) => {
        cachedProbe = result
        terminalProbeError = undefined
        setCapability('supported')
        return result
      },
      (error: unknown) => {
        const { error: normalized, nodeMissing } = toProbeError(error)
        if (nodeMissing) {
          const bridgeError = normalized instanceof ExecHostBridgeError
            ? normalized
            : nodeNotFoundError(alias, errorMessage(normalized), { cause: normalized })
          terminalProbeError = bridgeError
          setCapability('unsupported', bridgeError)
          throw bridgeError
        }
        throw normalized
      },
    )
    probePromise = pending
    try { return await pending } finally { if (probePromise === pending) probePromise = undefined }
  }

  const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p)

  const resolveHome = async (signal?: AbortSignal): Promise<string> => {
    if (options.remoteHome !== undefined) {
      if (!options.remoteHome.startsWith('/')) throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `remoteHome must be absolute (got ${JSON.stringify(options.remoteHome)})`)
      return trimSlash(options.remoteHome)
    }
    if (resolvedHome !== undefined) return resolvedHome
    if (typeof options.resolveRemoteHome === 'function') {
      const home = (await options.resolveRemoteHome(alias, signal)).trim()
      if (!home.startsWith('/')) throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `cannot resolve remote home on "${alias}"`)
      return (resolvedHome = trimSlash(home))
    }
    let lastError: unknown
    for (const cmd of ['printf %s "$HOME"', 'getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6']) {
      try {
        const res = await runExec(engine, alias, cmd, signal)
        const home = (res?.stdout ?? '').trim()
        if (res?.success !== false && home.startsWith('/') && !home.includes('\0') && !home.includes('\n')) {
          return (resolvedHome = trimSlash(home))
        }
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        lastError = error
      }
    }
    throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `cannot resolve remote home on "${alias}"${lastError ? `: ${errorMessage(lastError)}` : ''}`, { cause: lastError })
  }

  const remoteFileMatches = async (remotePath: string, signal?: AbortSignal): Promise<boolean> => {
    if (typeof engine.readFile !== 'function') return false
    try {
      const expected = daemon.sourceBytes.byteLength
      if (typeof engine.stat === 'function') {
        const stat = await engine.stat(alias, remotePath, signal)
        if ((stat?.type !== undefined && stat.type !== 'file') || (typeof stat?.size === 'number' && stat.size !== expected)) return false
      }
      const raw = await engine.readFile(alias, remotePath, expected + 1, signal)
      const buf = isRecord(raw) && 'content' in raw ? raw.content : raw
      const content = Buffer.isBuffer(buf) ? buf : buf instanceof Uint8Array ? Buffer.from(buf) : undefined
      return content !== undefined && sha256Hex(content) === daemon.digest
    } catch (error) {
      if (signal?.aborted === true) throw abortReason(signal)
      return false
    }
  }

  const uploadDaemon = async (remotePath: string, signal?: AbortSignal): Promise<void> => {
    let tempDir: string | undefined
    try {
      let localPath = options.localDaemonPath ?? daemon.localPath
      if (localPath !== undefined) {
        try { if (sha256Hex(await readLocalFile(localPath)) !== daemon.digest) localPath = undefined }
        catch { localPath = undefined }
      }
      if (localPath === undefined) {
        tempDir = await mkdtemp(join(tmpdir(), 'dsh-hardssh-exec-host-'))
        localPath = join(tempDir, `exec-host-daemon-${daemon.digest.slice(0, 12)}.mjs`)
        await writeFile(localPath, daemon.sourceBytes, { mode: 0o600 })
      }
      if (typeof options.uploadDaemon === 'function') {
        await options.uploadDaemon(alias, remotePath, localPath, signal)
      } else if (typeof engine.rename === 'function') {
        const staged = `${remotePath}.tmp-${randomUUID()}`
        let uploaded = false
        try {
          await engine.upload(alias, localPath, staged, false, undefined, signal)
          uploaded = true
          await runExec(engine, alias, `chmod 700 -- ${shellQuote(posix.dirname(remotePath))} 2>/dev/null || true; chmod 600 -- ${shellQuote(staged)}`, signal)
          await engine.rename(alias, staged, remotePath, signal)
          uploaded = false
        } finally {
          if (uploaded && typeof engine.rm === 'function') await engine.rm(alias, staged, false).catch(() => {})
        }
      } else {
        await engine.upload(alias, localPath, remotePath, false, undefined, signal)
      }
    } catch (error) {
      if (signal?.aborted === true) throw abortReason(signal)
      throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `Failed to upload execution daemon to "${remotePath}" on "${alias}": ${errorMessage(error)}`, { cause: error })
    } finally {
      if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  return {
    alias,
    probe,
    getNodeCapability: () => capability,
    resetNodeProbe() {
      cachedProbe = undefined
      terminalProbeError = undefined
      probePromise = undefined
      resolvedHome = undefined
      capability = 'unknown'
    },
    async open(context: ExecHostTransportOpenContext = {}): Promise<ExecHostChannel> {
      const { signal, progress } = context
      throwIfAborted(signal)
      try { progress?.stage?.('connect'); progress?.stage?.('platform') } catch { /* advisory */ }
      const node = await probe(signal)
      try { progress?.log?.('info', `Node.js ${node.version} on "${alias}" satisfies ${nodeRange}`) } catch { /* advisory */ }
      throwIfAborted(signal)
      try { progress?.stage?.('node') } catch { /* advisory */ }

      const home = await resolveHome(signal)
      const remoteDir = options.remoteCacheDir ?? posix.join(home, '.cache', 'dsh-hardssh')
      const remotePath = options.remoteDaemonPath ?? posix.join(remoteDir, `exec-host-daemon-${daemon.digest.slice(0, 12)}.mjs`)
      if (!remotePath.startsWith('/')) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `remote daemon path must be absolute (got ${JSON.stringify(remotePath)})`)
      }
      if (!(await remoteFileMatches(remotePath, signal))) {
        await uploadDaemon(remotePath, signal)
        if (options.verifyUpload === true && typeof engine.readFile === 'function' && !(await remoteFileMatches(remotePath, signal))) {
          throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `Uploaded execution daemon at "${remotePath}" on "${alias}" failed SHA-256 verification`)
        }
      }
      throwIfAborted(signal)
      const command = buildDaemonLaunchCommand(node.nodePath || nodePath, remotePath, daemon.digest)
      let session: ExecHostExecSessionLike
      try {
        session = await engine.openExec(alias, command)
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_START_FAILED, `Failed to start execution daemon on "${alias}": ${errorMessage(error)}`, { cause: error })
      }
      if (signal?.aborted === true) {
        try { session.close() } catch { /* gone */ }
        throw abortReason(signal)
      }
      return createChannel(session, alias)
    },
    async copy(request: ExecHostCopyRequest, copyOptions: ExecHostCopyOptions = {}): Promise<'copied' | 'unsupported'> {
      const { signal, onProgress } = copyOptions
      throwIfAborted(signal)
      if (!isRecord(request) || (request.direction !== 'upload' && request.direction !== 'download') || !request.localPath || !request.remotePath) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_COPY_FAILED, 'invalid file copy request')
      }
      const progress = typeof onProgress === 'function'
        ? (v: unknown) => {
            const bytes = typeof v === 'number' ? v : isRecord(v) && typeof v.transferred === 'number' ? v.transferred : isRecord(v) && typeof v.bytes === 'number' ? v.bytes : 0
            try { onProgress(bytes) } catch { /* advisory */ }
          }
        : undefined
      try {
        if (request.direction === 'upload') {
          await engine.upload(alias, request.localPath, request.remotePath, false, progress, signal)
        } else {
          if (typeof engine.download !== 'function') return 'unsupported'
          await engine.download(alias, request.remotePath, request.localPath, progress, signal)
        }
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        throw new ExecHostBridgeError(EXEC_HOST_SSH_COPY_FAILED, `SFTP ${request.direction} for "${alias}" failed: ${errorMessage(error)}`, { cause: error })
      }
      return 'copied'
    },
  }
}

function createChannel(session: ExecHostExecSessionLike, alias: string): ExecHostChannel {
  const input = new PassThrough()
  let stderr = ''
  let settled = false
  let closed = false
  let resolveEnded!: (error: Error) => void
  const ended = new Promise<Error>((resolve) => { resolveEnded = resolve })

  const finish = (error: Error): void => {
    if (settled) return
    settled = true
    resolveEnded(error)
    try { input.end() } catch { /* destroyed */ }
  }

  session.onData = (chunk) => { if (!settled) try { input.write(chunk) } catch { /* gone */ } }
  session.onErrData = (chunk) => {
    if (settled) return
    stderr += chunk.toString('utf8')
    if (stderr.length > 8192) stderr = stderr.slice(-8192)
  }
  session.onExit = (code, error) => {
    const detail = (error ?? '').trim() || stderr.trim()
    const exit = code === null || code === undefined ? '' : ` (exit code ${code})`
    finish(new Error(`Execution host "${alias}" daemon channel closed${exit}${detail ? `: ${detail}` : ''}`))
  }
  session.stdin.on('error', () => {})

  return {
    input,
    output: session.stdin,
    security: { kind: 'authenticated-transport' },
    ended,
    close() {
      if (closed) return
      closed = true
      try { session.close() } catch { /* gone */ }
      finish(new Error(`Execution host "${alias}" daemon channel was closed`))
    },
  }
}
