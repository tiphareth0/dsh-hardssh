/**
 * Plane 1 transport: an `ExecHostTransport`-shaped adapter over the existing
 * `SshEngine` (ssh2 pooled connection + SFTP upload + streaming exec).
 *
 * This module intentionally defines LOCAL structural types instead of importing
 * `@deepseek-ai/dsh-exec-host` at build time. The official registry only needs
 * `{ open(context), copy?(request, options) }`; `open` returns a channel shaped
 * `{ input, output, security: { kind: 'authenticated-transport' }, ended, close }`.
 *
 * The daemon bundle is resolved/read by `daemon-loader.ts` and uploaded to
 * `~/.cache/dsh-hardssh/exec-host-daemon-<digest12>.mjs`. Node.js is probed
 * through the SSH connection (`node -v`); there is NO network download and no
 * fallback binary installation. When Node is missing or older than the daemon
 * banner requires, `open` throws an error with
 * `code = 'EXEC_HOST_SSH_NODE_NOT_FOUND'` so the caller can leave the session on
 * Plane 2.
 *
 * @module dsh-hardssh/exec-host-bridge/transport
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile as readLocalFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { PassThrough, type Writable } from 'node:stream'
import { shellQuote } from '../shell.ts'
import {
  parseDaemonBanner,
  parseNodeVersion,
  satisfiesNodeRange,
  type LoadedExecHostDaemon,
} from './daemon-loader.ts'

export { parseNodeVersion, satisfiesNodeRange } from './daemon-loader.ts'

/** Error code that means "this host has no usable Node.js" (Plane 2 fallback). */
export const EXEC_HOST_SSH_NODE_NOT_FOUND = 'EXEC_HOST_SSH_NODE_NOT_FOUND' as const
export const EXEC_HOST_SSH_DAEMON_UNAVAILABLE = 'EXEC_HOST_SSH_DAEMON_UNAVAILABLE' as const
export const EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED = 'EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED' as const
export const EXEC_HOST_SSH_DAEMON_START_FAILED = 'EXEC_HOST_SSH_DAEMON_START_FAILED' as const
export const EXEC_HOST_SSH_COPY_FAILED = 'EXEC_HOST_SSH_COPY_FAILED' as const

/** Capability of one host's Node.js for the daemon's semver requirement. */
export type NodeCapability = 'unknown' | 'supported' | 'unsupported'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export interface ExecHostBridgeErrorDetails {
  cause?: unknown
  /** True only when the host deterministically lacks a usable Node.js. */
  nodeMissing?: boolean
  nodeVersion?: string
  range?: string
}

/** Bridge-owned error carrying a stable machine-readable `code`. */
export class ExecHostBridgeError extends Error {
  readonly code: string
  readonly nodeMissing: boolean
  readonly nodeVersion?: string
  readonly range?: string

  constructor(code: string, message: string, details: ExecHostBridgeErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ExecHostBridgeError'
    this.code = code
    this.nodeMissing = details.nodeMissing === true
    this.nodeVersion = details.nodeVersion
    this.range = details.range
  }
}

/** Alias matching the official SSH provider's error naming. */
export const ExecHostSshError = ExecHostBridgeError

/** Whether an error (or one of its causes) means Node.js is unavailable. */
export function isExecHostNodeNotFoundError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || depth > 5) return false
  if (error instanceof ExecHostBridgeError) {
    return error.code === EXEC_HOST_SSH_NODE_NOT_FOUND
  }
  if (isRecord(error)) {
    if (error.code === EXEC_HOST_SSH_NODE_NOT_FOUND) return true
    if (error.cause !== undefined) return isExecHostNodeNotFoundError(error.cause, depth + 1)
  } else if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    if (cause !== undefined) return isExecHostNodeNotFoundError(cause, depth + 1)
  }
  return false
}

/** Result shape shared by `SshEngine.exec` (structural subset). */
export interface SshExecResultLike {
  success?: boolean
  exitCode?: number | null
  timedOut?: boolean
  stdout?: string
  stderr?: string
  error?: string
}

/** Third-argument options accepted by the real `SshEngine.exec`. */
export interface SshExecOptionsLike {
  signal?: AbortSignal
  timeoutMs?: number
}

/** Streaming exec session shape (structural subset of `ExecSession`). */
export interface ExecHostExecSessionLike {
  stdin: Writable
  onData?: (data: Buffer) => void
  onErrData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  send?(data: string): void
  end?(data?: string): void
  close(): void
  signal?(name: string): void
  pause?(): void
  resume?(): void
}

/** Structural subset of `SshEngine` used by the bridge transport. */
export interface ExecHostSshEngine {
  exec(alias: string, command: string, options?: SshExecOptionsLike): Promise<SshExecResultLike>
  upload(
    alias: string,
    localPath: string,
    remotePath: string,
    recursive: boolean,
    onProgress?: (progress: unknown) => void,
    signal?: AbortSignal,
  ): Promise<unknown>
  download(
    alias: string,
    remotePath: string,
    localPath: string,
    onProgress?: (progress: unknown) => void,
    signal?: AbortSignal,
  ): Promise<unknown>
  openExec(alias: string, command: string): Promise<ExecHostExecSessionLike>
  list?(): Array<{ alias: string; displayName?: string; label?: string; description?: string }>
  stat?(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type?: string; size?: number; mtimeMs?: number; mode?: number }>
  readFile?(alias: string, remotePath: string, maxBytes?: number, signal?: AbortSignal): Promise<{ content?: unknown; size?: number } | unknown>
}

// ---------------------------------------------- official transport shape

export interface ExecHostProgressLike {
  stage?(stage: string): void
  log?(level: string, message: string): void
}

export interface ExecHostTransportOpenContext {
  signal?: AbortSignal
  killGraceMs?: number
  confirm?: (question: unknown) => Promise<boolean> | boolean
  progress?: ExecHostProgressLike
}

/** The channel shape consumed by the official `ExecHostRegistry`. */
export interface ExecHostChannel {
  input: PassThrough
  output: Writable
  security: { kind: 'authenticated-transport' }
  /** Resolves (never rejects) with the reason the channel ended. */
  ended: Promise<Error>
  close(): void
}

/** Official file-copy request (absolute paths; response is the remote path). */
export interface ExecHostCopyRequest {
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
}

export interface ExecHostCopyOptions {
  signal?: AbortSignal
  maxBytesPerSecond?: number
  compression?: boolean
  onProgress?: (bytes: number) => void
  confirm?: unknown
}

/** Local structural stand-in for the official `ExecHostTransport`. */
export interface ExecHostTransport {
  open(context: ExecHostTransportOpenContext): Promise<ExecHostChannel>
  copy?(request: ExecHostCopyRequest, options?: ExecHostCopyOptions): Promise<'copied' | 'unsupported'>
}

/** Transport returned by `createExecHostTransport` (extras are bridge-local). */
export interface ExecHostBridgeTransport extends ExecHostTransport {
  copy(request: ExecHostCopyRequest, options?: ExecHostCopyOptions): Promise<'copied' | 'unsupported'>
  readonly alias: string
  /** Probe Node.js against the daemon range (cached on success/failure). */
  probe(signal?: AbortSignal): Promise<NodeProbeResult>
  getNodeCapability(): NodeCapability
  resetNodeProbe(): void
}

export interface NodeProbeResult {
  alias: string
  /** Normalized version, e.g. `v24.22.3`. */
  version: string
  range: string
  satisfied: boolean
  nodePath: string
}

export interface ExecHostLoggerLike {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
  debug?(message: string): void
}

/** Minimal daemon description accepted by the transport. */
export type ExecHostDaemonInput = LoadedExecHostDaemon | {
  available?: boolean
  source: string
  digest?: string
  digest12?: string
  node?: string
  banner?: { node?: string; metadata?: { node?: string }; [key: string]: unknown }
  path?: string
  daemonPath?: string
  [key: string]: unknown
}

export interface ExecHostTransportOptions {
  engine: ExecHostSshEngine
  alias: string
  daemon: ExecHostDaemonInput
  logger?: ExecHostLoggerLike
  /** Command used for the probe; default `node -v`. */
  nodeCommand?: string
  /** Remote Node.js executable used to launch the daemon; default `node`. */
  nodePath?: string
  /** Override the semver range normally read from the daemon banner. */
  nodeRange?: string
  /** Absolute remote cache directory; default `$HOME/.cache/dsh-hardssh`. */
  remoteCacheDir?: string
  /** Explicit absolute remote daemon path (overrides the cache path). */
  remoteDaemonPath?: string
  /** Explicit local daemon file to upload (overrides writing `source` to a temp file). */
  localDaemonPath?: string
  /** Remote home directory; skips the `$HOME` probe when supplied. */
  remoteHome?: string
  /** Custom home resolver (alias -> absolute POSIX path). */
  resolveRemoteHome?: (alias: string, signal?: AbortSignal) => Promise<string>
  /** Custom Node probe (alias, range, signal); used by the bridge/tests. */
  probeNode?: (alias: string, range: string, signal?: AbortSignal) => Promise<NodeProbeResult | string | boolean | void>
  /** Custom daemon upload (alias, remotePath, localPath, signal). */
  uploadDaemon?: (alias: string, remotePath: string, localPath: string, signal?: AbortSignal) => Promise<void>
  /** Re-read the remote file after upload and verify its SHA-256. Default false. */
  verifyUpload?: boolean
  /** Called whenever the host's Node capability changes. */
  onNodeCapability?: (alias: string, capability: NodeCapability, error?: ExecHostBridgeError) => void
}

function callLogger(logger: ExecHostLoggerLike | undefined, level: 'info' | 'warn' | 'error' | 'debug', message: string): void {
  if (logger === undefined) return
  try {
    logger[level]?.(message)
  } catch {
    // A broken logger must never break the transport.
  }
}

function progressStage(progress: ExecHostProgressLike | undefined, stage: string): void {
  try {
    progress?.stage?.(stage)
  } catch {
    // Progress reporting is best effort (the official registry ignores throws too).
  }
}

function progressLog(progress: ExecHostProgressLike | undefined, level: string, message: string): void {
  try {
    progress?.log?.(level, message)
  } catch {
    // Best effort.
  }
}

function abortReason(signal: AbortSignal | undefined): unknown {
  if (signal === undefined) return undefined
  const reason = signal.reason
  return reason instanceof Error ? reason : new ExecHostBridgeError('EXEC_HOST_SSH_ABORTED', 'Execution host operation was aborted')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    const reason = abortReason(signal)
    throw reason instanceof Error ? reason : new ExecHostBridgeError('EXEC_HOST_SSH_ABORTED', 'Execution host operation was aborted')
  }
}

function runExec(
  engine: ExecHostSshEngine,
  alias: string,
  command: string,
  signal: AbortSignal | undefined,
): Promise<SshExecResultLike> {
  // Two-argument form is used when no signal exists: keeps fakes and the public
  // probe contract (`engine.exec(alias, 'node -v')`) simple and predictable.
  if (signal === undefined) return engine.exec(alias, command)
  return engine.exec(alias, command, { signal, timeoutMs: 30_000 })
}

function nodeNotFoundError(alias: string, message: string, details: ExecHostBridgeErrorDetails = {}): ExecHostBridgeError {
  return new ExecHostBridgeError(EXEC_HOST_SSH_NODE_NOT_FOUND, message, details)
}

/**
 * Probe Node.js over an existing `SshEngine` connection (`node -v`) and check
 * it against the daemon's required range. Never downloads a runtime.
 */
export async function probeRemoteNode(
  engine: ExecHostSshEngine,
  alias: string,
  range: string,
  options: { signal?: AbortSignal; command?: string; nodePath?: string } = {},
): Promise<NodeProbeResult> {
  const { signal } = options
  throwIfAborted(signal)
  const command = options.command ?? 'node -v'
  let result: SshExecResultLike
  try {
    result = await runExec(engine, alias, command, signal)
  } catch (error) {
    if (signal?.aborted === true) throw abortReason(signal)
    throw nodeNotFoundError(
      alias,
      `Cannot probe Node.js on "${alias}" (${command} failed: ${errorMessage(error)}). No runtime download is attempted; staying on Plane 2.`,
      { cause: error },
    )
  }
  const raw = typeof result?.stdout === 'string' ? result.stdout : ''
  const version = parseNodeVersion(raw)
  if (result?.success === false || version === undefined) {
    const detail = (result?.stderr ?? result?.error ?? '').trim()
    throw nodeNotFoundError(
      alias,
      `Node.js is not available on "${alias}" (${command} failed${detail === '' ? '' : `: ${detail}`}). No runtime download is attempted; staying on Plane 2.`,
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
  return {
    alias,
    version,
    range,
    satisfied: true,
    nodePath: options.nodePath ?? 'node',
  }
}

function digestOf(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeDaemon(daemon: ExecHostDaemonInput): {
  source: string
  digest: string
  sourceBytes: Buffer
  nodeRange: string
  localPath?: string
} {
  if (!isRecord(daemon) || typeof daemon.source !== 'string') {
    throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, 'execution daemon source is missing')
  }
  if (daemon.available === false) {
    const unavailableReason = (daemon as unknown as { reason?: unknown }).reason
    const reason = typeof unavailableReason === 'string' ? unavailableReason : 'daemon is unavailable'
    throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, reason)
  }
  const source = daemon.source
  const digest = typeof daemon.digest === 'string' && /^[0-9a-f]{64}$/i.test(daemon.digest)
    ? daemon.digest
    : digestOf(source)
  let nodeRange = typeof daemon.node === 'string' && daemon.node.trim() !== ''
    ? daemon.node.trim()
    : undefined
  if (nodeRange === undefined && isRecord(daemon.banner)) {
    if (typeof daemon.banner.node === 'string' && daemon.banner.node.trim() !== '') {
      nodeRange = daemon.banner.node.trim()
    } else if (isRecord(daemon.banner.metadata) && typeof daemon.banner.metadata.node === 'string') {
      nodeRange = daemon.banner.metadata.node.trim()
    }
  }
  if (nodeRange === undefined) {
    try {
      nodeRange = parseDaemonBanner(source).node
    } catch (error) {
      throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UNAVAILABLE, `daemon banner is invalid: ${errorMessage(error)}`, { cause: error })
    }
  }
  const localPath = typeof daemon.path === 'string'
    ? daemon.path
    : typeof daemon.daemonPath === 'string'
      ? daemon.daemonPath
      : undefined
  return { source, digest, sourceBytes: Buffer.from(source, 'utf8'), nodeRange, localPath }
}

function extractFileContent(value: unknown): Buffer | undefined {
  const content = isRecord(value) && 'content' in value ? value.content : value
  if (Buffer.isBuffer(content)) return content
  if (content instanceof Uint8Array) return Buffer.from(content)
  if (typeof content === 'string') return Buffer.from(content, 'utf8')
  return undefined
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

/** Build the POSIX shell command that verifies and imports the uploaded daemon. */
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
  const args = [
    nodePath,
    '--input-type=module',
    '-e',
    launch,
    daemonPath,
    'serve',
    '--stdio',
  ]
  return `exec ${args.map(shellQuote).join(' ')}`
}

/**
 * Create the `ExecHostTransport`-compatible object for one SSH host.
 */
export function createExecHostTransport(options: ExecHostTransportOptions): ExecHostBridgeTransport {
  const { engine, alias, logger } = options
  const daemon = normalizeDaemon(options.daemon)
  const nodeRange = options.nodeRange?.trim() ?? daemon.nodeRange
  const nodeCommand = options.nodeCommand ?? 'node -v'
  const nodePath = options.nodePath ?? 'node'
  const sourceBytesLength = daemon.sourceBytes.byteLength

  let capability: NodeCapability = 'unknown'
  let cachedProbe: NodeProbeResult | undefined
  let probePromise: Promise<NodeProbeResult> | undefined
  let terminalProbeError: ExecHostBridgeError | undefined
  let resolvedHome: string | undefined

  const setCapability = (next: NodeCapability, error?: ExecHostBridgeError): void => {
    capability = next
    try {
      options.onNodeCapability?.(alias, next, error)
    } catch {
      // Listener failures must not affect the transport.
    }
  }

  const toProbeError = (error: unknown): { error: Error; nodeMissing: boolean } => {
    if (isExecHostNodeNotFoundError(error)) {
      const bridgeError = error instanceof ExecHostBridgeError
        ? error
        : nodeNotFoundError(alias, errorMessage(error), { cause: error, nodeMissing: true })
      return { error: bridgeError, nodeMissing: true }
    }
    if (isRecord(error) && typeof error.code === 'string' && error.code.startsWith('EXEC_HOST_')) {
      const bridgeError = new ExecHostBridgeError(error.code, errorMessage(error), { cause: error, nodeMissing: error.code === EXEC_HOST_SSH_NODE_NOT_FOUND })
      return { error: bridgeError, nodeMissing: bridgeError.nodeMissing }
    }
    return { error: error instanceof Error ? error : new Error(errorMessage(error)), nodeMissing: false }
  }

  const normalizeProbe = (value: NodeProbeResult | string | boolean | void): NodeProbeResult | undefined => {
    if (value === undefined) return undefined
    if (typeof value === 'boolean') {
      if (value) return { alias, version: 'unknown', range: nodeRange, satisfied: true, nodePath }
      throw nodeNotFoundError(alias, `Node.js probe on "${alias}" reported unavailable`, { nodeMissing: true })
    }
    if (typeof value === 'string') {
      const version = parseNodeVersion(value) ?? value
      if (!satisfiesNodeRange(version, nodeRange)) {
        throw nodeNotFoundError(alias, `Node.js ${version} on "${alias}" does not satisfy ${nodeRange}`, { nodeMissing: true, nodeVersion: version, range: nodeRange })
      }
      return { alias, version, range: nodeRange, satisfied: true, nodePath }
    }
    if (isRecord(value)) {
      const record = value as unknown as Partial<NodeProbeResult>
      const version = typeof record.version === 'string' ? record.version : undefined
      if (record.satisfied === false) {
        throw nodeNotFoundError(alias, `Node.js ${version ?? 'unknown'} on "${alias}" does not satisfy ${nodeRange}`, { nodeMissing: true, nodeVersion: version, range: nodeRange })
      }
      if (version !== undefined) {
        const satisfied = satisfiesNodeRange(version, nodeRange)
        if (!satisfied) {
          throw nodeNotFoundError(alias, `Node.js ${version} on "${alias}" does not satisfy ${nodeRange}`, { nodeMissing: true, nodeVersion: version, range: nodeRange })
        }
        return { alias, version, range: nodeRange, satisfied: true, nodePath: record.nodePath ?? nodePath }
      }
    }
    return undefined
  }

  const runNodeProbe = async (signal: AbortSignal | undefined): Promise<NodeProbeResult> => {
    if (typeof options.probeNode === 'function') {
      const custom = normalizeProbe(await options.probeNode(alias, nodeRange, signal))
      if (custom !== undefined) return custom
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
        const normalized = toProbeError(error)
        if (normalized.nodeMissing) {
          const bridgeError = normalized.error instanceof ExecHostBridgeError
            ? normalized.error
            : nodeNotFoundError(alias, errorMessage(normalized.error), { cause: normalized.error, nodeMissing: true })
          terminalProbeError = bridgeError
          setCapability('unsupported', bridgeError)
          throw bridgeError
        }
        throw normalized.error
      },
    )
    probePromise = pending
    try {
      return await pending
    } finally {
      if (probePromise === pending) probePromise = undefined
    }
  }

  const resolveHome = async (signal: AbortSignal | undefined): Promise<string> => {
    const explicit = options.remoteHome
    if (explicit !== undefined) {
      if (!explicit.startsWith('/')) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `remoteHome must be an absolute POSIX path (got ${JSON.stringify(explicit)})`)
      }
      return trimTrailingSlash(explicit)
    }
    if (resolvedHome !== undefined) return resolvedHome
    if (typeof options.resolveRemoteHome === 'function') {
      const home = (await options.resolveRemoteHome(alias, signal)).trim()
      if (!home.startsWith('/')) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `cannot resolve remote home on "${alias}" (got ${JSON.stringify(home)})`)
      }
      resolvedHome = trimTrailingSlash(home)
      return resolvedHome
    }
    const commands = ['printf %s "$HOME"', 'getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6']
    let lastError: unknown
    for (const command of commands) {
      try {
        const result = await runExec(engine, alias, command, signal)
        const home = (result?.stdout ?? '').trim()
        if (result?.success !== false && home.startsWith('/') && !home.includes('\0') && !home.includes('\n')) {
          resolvedHome = trimTrailingSlash(home)
          return resolvedHome
        }
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        lastError = error
      }
    }
    throw new ExecHostBridgeError(
      EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED,
      `cannot resolve remote home directory on "${alias}"${lastError === undefined ? '' : `: ${errorMessage(lastError)}`}`,
      { cause: lastError },
    )
  }

  const remoteFileMatches = async (
    remotePath: string,
    expectedLength: number,
    digest: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    if (typeof engine.readFile !== 'function') return false
    try {
      if (typeof engine.stat === 'function') {
        const stat = await engine.stat(alias, remotePath, signal)
        if (stat?.type !== undefined && stat.type !== 'file') return false
        if (typeof stat?.size === 'number' && stat.size !== expectedLength) return false
      }
      const value = await engine.readFile(alias, remotePath, expectedLength + 1, signal)
      const content = extractFileContent(value)
      if (content === undefined) return false
      return digestOf(content) === digest
    } catch (error) {
      if (signal?.aborted === true) throw abortReason(signal)
      return false
    }
  }

  const uploadDaemon = async (remotePath: string, signal: AbortSignal | undefined): Promise<void> => {
    let tempDir: string | undefined
    try {
      let localPath = options.localDaemonPath ?? daemon.localPath
      if (localPath !== undefined) {
        // Only reuse an existing local bundle if it is exactly what we expect.
        try {
          const localBytes = await readLocalFile(localPath)
          if (digestOf(localBytes) !== daemon.digest) localPath = undefined
        } catch {
          localPath = undefined
        }
      }
      if (localPath === undefined) {
        tempDir = await mkdtemp(join(tmpdir(), 'dsh-hardssh-exec-host-'))
        localPath = join(tempDir, `exec-host-daemon-${daemon.digest.slice(0, 12)}.mjs`)
        await writeFile(localPath, daemon.sourceBytes, { mode: 0o600 })
      }
      if (typeof options.uploadDaemon === 'function') {
        await options.uploadDaemon(alias, remotePath, localPath, signal)
      } else {
        await engine.upload(alias, localPath, remotePath, false, undefined, signal)
      }
    } catch (error) {
      if (signal?.aborted === true) throw abortReason(signal)
      throw new ExecHostBridgeError(
        EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED,
        `Failed to upload execution daemon to "${remotePath}" on "${alias}": ${errorMessage(error)}`,
        { cause: error },
      )
    } finally {
      if (tempDir !== undefined) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  const transport: ExecHostBridgeTransport = {
    alias,
    async probe(signal?: AbortSignal): Promise<NodeProbeResult> {
      return await probe(signal)
    },
    getNodeCapability(): NodeCapability {
      return capability
    },
    resetNodeProbe(): void {
      cachedProbe = undefined
      terminalProbeError = undefined
      probePromise = undefined
      resolvedHome = undefined
      capability = 'unknown'
    },
    async open(context: ExecHostTransportOpenContext = {}): Promise<ExecHostChannel> {
      const signal = context.signal
      const progress = context.progress
      throwIfAborted(signal)
      progressStage(progress, 'connect')
      progressStage(progress, 'platform')
      const node = await probe(signal)
      progressLog(progress, 'info', `Node.js ${node.version} on "${alias}" satisfies ${nodeRange}`)
      throwIfAborted(signal)
      progressStage(progress, 'node')

      const home = await resolveHome(signal)
      const remoteDir = options.remoteCacheDir ?? posix.join(home, '.cache', 'dsh-hardssh')
      const remotePath = options.remoteDaemonPath ?? posix.join(remoteDir, `exec-host-daemon-${daemon.digest.slice(0, 12)}.mjs`)
      if (!remotePath.startsWith('/')) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED, `remote daemon path must be absolute (got ${JSON.stringify(remotePath)})`)
      }
      if (await remoteFileMatches(remotePath, sourceBytesLength, daemon.digest, signal)) {
        progressLog(progress, 'info', `Reuse execution daemon ${remotePath} (sha256 verified)`)
      } else {
        progressLog(progress, 'info', `Upload execution daemon to ${remotePath}`)
        await uploadDaemon(remotePath, signal)
        if (options.verifyUpload === true && typeof engine.readFile === 'function') {
          const verified = await remoteFileMatches(remotePath, sourceBytesLength, daemon.digest, signal)
          if (!verified) {
            throw new ExecHostBridgeError(
              EXEC_HOST_SSH_DAEMON_UPLOAD_FAILED,
              `Uploaded execution daemon at "${remotePath}" on "${alias}" failed SHA-256 verification`,
            )
          }
        }
      }
      throwIfAborted(signal)
      const command = buildDaemonLaunchCommand(nodePath, remotePath, daemon.digest)
      let session: ExecHostExecSessionLike
      try {
        session = await engine.openExec(alias, command)
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        throw new ExecHostBridgeError(
          EXEC_HOST_SSH_DAEMON_START_FAILED,
          `Failed to start execution daemon on "${alias}": ${errorMessage(error)}`,
          { cause: error },
        )
      }
      if (signal?.aborted === true) {
        try { session.close() } catch { /* channel already gone */ }
        throw abortReason(signal)
      }
      return createChannel(session, alias)
    },
    async copy(request: ExecHostCopyRequest, copyOptions: ExecHostCopyOptions = {}): Promise<'copied' | 'unsupported'> {
      const signal = copyOptions.signal
      throwIfAborted(signal)
      if (!isRecord(request)) {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_COPY_FAILED, 'file copy request is missing')
      }
      const { direction, localPath, remotePath } = request
      if (direction !== 'upload' && direction !== 'download') {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_COPY_FAILED, `unknown file copy direction ${JSON.stringify(direction)}`)
      }
      if (typeof localPath !== 'string' || typeof remotePath !== 'string' || localPath === '' || remotePath === '') {
        throw new ExecHostBridgeError(EXEC_HOST_SSH_COPY_FAILED, 'file copy requires non-empty localPath and remotePath')
      }
      const onProgress = copyOptions.onProgress
      const progress = typeof onProgress === 'function'
        ? (value: unknown): void => {
            let bytes = 0
            if (typeof value === 'number') bytes = value
            else if (isRecord(value)) {
              if (typeof value.transferred === 'number') bytes = value.transferred
              else if (typeof value.bytes === 'number') bytes = value.bytes
            }
            try {
              onProgress(bytes)
            } catch {
              // Progress callbacks are advisory; never abort the copy for them.
            }
          }
        : undefined
      try {
        if (direction === 'upload') {
          await engine.upload(alias, localPath, remotePath, false, progress, signal)
        } else {
          await engine.download(alias, remotePath, localPath, progress, signal)
        }
      } catch (error) {
        if (signal?.aborted === true) throw abortReason(signal)
        throw new ExecHostBridgeError(
          EXEC_HOST_SSH_COPY_FAILED,
          `SFTP ${direction} for "${alias}" failed (${localPath} <-> ${remotePath}): ${errorMessage(error)}`,
          { cause: error },
        )
      }
      return 'copied'
    },
  }
  return transport
}

/** Alias kept for callers that prefer the explicit SSH naming. */
export const createSshExecHostTransport = createExecHostTransport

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
    try { input.end() } catch { /* stream already destroyed */ }
  }

  const describeEnd = (code: number | null | undefined, error: string | undefined): Error => {
    const detail = (error ?? '').trim() !== '' ? (error ?? '').trim() : stderr.trim()
    const exit = code === null || code === undefined ? '' : ` (exit code ${code})`
    return new Error(`Execution host "${alias}" daemon channel closed${exit}${detail === '' ? '' : `: ${detail}`}`)
  }

  session.onData = (chunk: Buffer): void => {
    if (settled) return
    try { input.write(chunk) } catch { /* consumer went away */ }
  }
  session.onErrData = (chunk: Buffer): void => {
    if (settled) return
    stderr += chunk.toString('utf8')
    if (stderr.length > 8192) stderr = stderr.slice(stderr.length - 8192)
  }
  session.onExit = (code: number | null, error?: string): void => {
    finish(describeEnd(code, error))
  }

  const close = (): void => {
    if (closed) return
    closed = true
    try { session.close() } catch { /* channel already gone */ }
    finish(new Error(`Execution host "${alias}" daemon channel was closed`))
  }

  return {
    input,
    output: session.stdin,
    security: { kind: 'authenticated-transport' },
    ended,
    close,
  }
}
