/**
 * Minimal `node:child_process`-shaped adapter over a workspace's
 * `SubprocessRuntime`. It is intentionally small: `spawn`, `execFile`, piped
 * stdio, `kill`/`terminate`, and the `exit` / `close` / `error` events that
 * common CLI wrappers listen for.
 *
 * @module dsh-hardssh/sdk/child-process-adapter
 */
import { EventEmitter } from 'node:events'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ChildProcessAdapter, WorkspaceTarget } from '../runtime/types.ts'
import { shellQuote } from '../shell.ts'

const SPAWN_GRACE_MS = 3_000

export interface ChildProcessSpawnOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Accepted for compatibility; the adapter always requests piped stdio. */
  stdio?: unknown
  signal?: AbortSignal
  shell?: boolean
}

export interface ChildProcessExecFileOptions extends ChildProcessSpawnOptions {
  timeout?: number
  maxBuffer?: number
  encoding?: BufferEncoding | 'buffer' | null
}

/** The subset of `ChildProcess` this adapter reproduces. */
export interface ChildProcessLike extends EventEmitter {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly pid: number
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly killed: boolean
  kill(signal?: NodeJS.Signals | string): boolean
  terminate(): void
}

export interface ChildProcessExecFileResult {
  stdout: string | Buffer
  stderr: string | Buffer
}

export type ChildProcessExecFilePromise = Promise<ChildProcessExecFileResult> & {
  stdout?: unknown
  stderr?: unknown
  on?: unknown
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function buildArgv(
  command: string,
  args: readonly string[],
  shell: boolean,
  platform: WorkspaceTarget['platform'],
): string[] {
  if (!shell) return [command, ...args]
  if (platform === 'win32') throw new Error('child-process-adapter: shell mode is not supported on win32 targets')
  // Let the command itself use shell syntax, but keep every argument quoted.
  const line = [command, ...args.map(arg => shellQuote(arg))].join(' ')
  return ['/bin/sh', '-c', line]
}

type Outcome = { code: number | null; signal: NodeJS.Signals | null }

class AdaptedChildProcess extends EventEmitter implements ChildProcessLike {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly pid = -1
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  killed = false
  lastError: Error | undefined
  private closed = false
  private forceKilled = false
  private failureEmitted = false
  private ownsStdin = false

  constructor(private readonly handle: SubprocessHandle | undefined, failure?: unknown) {
    super()

    if (handle?.stdin !== undefined) {
      this.stdin = handle.stdin
      // A write after the remote child died must not become an unhandled 'error'.
      handle.stdin.on('error', () => {})
    } else {
      const stdin = new PassThrough()
      this.stdin = stdin
      this.ownsStdin = true
      stdin.on('error', () => {})
      stdin.resume()
    }

    if (handle?.stdout !== undefined) {
      handle.stdout.on('error', (error: unknown) => { this.reportError(error) })
      handle.stdout.pipe(this.stdout)
    } else {
      this.stdout.end()
    }
    if (handle?.stderr !== undefined) {
      handle.stderr.on('error', (error: unknown) => { this.reportError(error) })
      handle.stderr.pipe(this.stderr)
    } else {
      this.stderr.end()
    }

    if (handle === undefined) {
      // Spawn failed before a process handle existed: report asynchronously so
      // callers have a chance to attach an 'error' listener after spawn().
      queueMicrotask(() => {
        this.reportError(failure ?? new Error('child-process-adapter: spawn failed'))
        this.complete({ code: null, signal: null })
      })
      return
    }

    Promise.resolve(handle.done).then(
      (outcome) => { this.waitAndComplete({ code: outcome.exitCode, signal: outcome.signal }) },
      (error: unknown) => {
        this.reportError(error)
        this.waitAndComplete({ code: null, signal: null })
      },
    )
  }

  private waitAndComplete(outcome: Outcome): void {
    const handle = this.handle
    if (handle === undefined) {
      this.complete(outcome)
      return
    }
    Promise.resolve(handle.waitForExit()).then(
      () => { this.complete(outcome) },
      (error: unknown) => {
        this.reportError(error)
        this.complete(outcome)
      },
    )
  }

  private complete(outcome: Outcome): void {
    if (this.closed) return
    this.closed = true
    this.exitCode = outcome.code
    this.signalCode = outcome.signal
    if (this.ownsStdin) this.stdin.end()
    this.emit('exit', this.exitCode, this.signalCode)
    // Wait for piped stdout/stderr sources to finish flushing into PassThrough
    // before closing; calling stdout.end() immediately races async pipe chunks.
    const waitPipe = (source: Readable | undefined, sink: PassThrough): Promise<void> => {
      if (source === undefined || source.readableEnded || source.destroyed) {
        if (!sink.writableEnded) sink.end()
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        const done = (): void => {
          source.off('end', done)
          source.off('close', done)
          source.off('error', done)
          if (!sink.writableEnded) sink.end()
          resolve()
        }
        source.once('end', done)
        source.once('close', done)
        source.once('error', done)
      })
    }
    void Promise.all([
      waitPipe(this.handle?.stdout, this.stdout),
      waitPipe(this.handle?.stderr, this.stderr),
    ]).then(() => {
      setImmediate(() => { this.emit('close', this.exitCode, this.signalCode) })
    })
  }

  private reportError(error: unknown): void {
    if (this.failureEmitted) return
    this.failureEmitted = true
    const failure = toError(error)
    this.lastError = failure
    // EventEmitter throws for an unhandled 'error'; mirror Node's contract for
    // listeners but do not crash callers that only use execFile-style awaits.
    if (this.listenerCount('error') > 0) this.emit('error', failure)
  }

  kill(signal?: NodeJS.Signals | string): boolean {
    if (this.closed) return false
    const isForce = signal === 'SIGKILL' || signal === 'KILL'
    if (isForce) {
      if (this.forceKilled) return false
      this.forceKilled = true
    } else if (this.killed) {
      return false
    }
    this.killed = true
    try {
      this.handle?.terminate()
    } catch {
      // The provider's range is already gone.
    }
    return true
  }

  terminate(): void {
    this.kill()
  }
}

function attachExecFile(
  promise: Promise<ChildProcessExecFileResult>,
  child: ChildProcessLike,
): ChildProcessExecFilePromise {
  const result = promise as ChildProcessExecFilePromise
  result.stdout = child.stdout
  result.stderr = child.stderr
  result.on = child.on.bind(child)
  return result
}

function createSpawn(
  target: Pick<WorkspaceTarget, 'subprocess' | 'root' | 'platform'>,
  command: string,
  args: readonly string[] = [],
  options: ChildProcessSpawnOptions = {},
): ChildProcessLike {
  let spec: SubprocessSpawnSpec
  try {
    spec = {
      argv: buildArgv(command, args, options.shell === true, target.platform),
      cwd: options.cwd ?? target.root,
      env: options.env,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: SPAWN_GRACE_MS,
      signal: options.signal,
    }
  } catch (error: unknown) {
    return new AdaptedChildProcess(undefined, error)
  }
  let handle: SubprocessHandle
  try {
    handle = target.subprocess.spawn(spec)
  } catch (error: unknown) {
    return new AdaptedChildProcess(undefined, error)
  }
  return new AdaptedChildProcess(handle)
}

function formatOutput(chunks: readonly Buffer[], encoding: string | null | undefined): string | Buffer {
  const buffer = Buffer.concat(chunks)
  if (encoding === 'buffer' || encoding === null) return buffer
  return buffer.toString((encoding ?? 'utf8') as BufferEncoding)
}

function createExecFile(
  target: Pick<WorkspaceTarget, 'subprocess' | 'root' | 'platform'>,
  command: string,
  args: readonly string[] = [],
  options: ChildProcessExecFileOptions = {},
): ChildProcessExecFilePromise {
  const encoding = options.encoding === undefined ? 'utf8' : options.encoding
  const maxBuffer = options.maxBuffer ?? 1024 * 1024
  const timeout = options.timeout ?? 0
  const child = createSpawn(target, command, args, options)
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []

  let settled = false
  let stdoutBytes = 0
  let stderrBytes = 0
  let timer: NodeJS.Timeout | undefined

  const makeOutput = () => ({
    stdout: formatOutput(stdoutChunks, encoding),
    stderr: formatOutput(stderrChunks, encoding),
  })

  const promise = new Promise<ChildProcessExecFileResult>((resolve, reject) => {
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      options.signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      child.kill()
      const reason = abortReason(options.signal as AbortSignal)
      // Wrap rather than mutating caller-owned signal.reason in-place.
      const error = Object.assign(new Error(reason.message, { cause: reason }), {
        name: reason.name || 'AbortError',
        code: (reason as { code?: string }).code ?? 'ABORT_ERR',
        killed: child.killed,
        ...makeOutput(),
      })
      fail(error)
    }

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes += buffer.length
      stdoutChunks.push(buffer)
      if (stdoutBytes > maxBuffer) {
        child.kill('SIGKILL')
        fail(Object.assign(new Error(`stdout maxBuffer length exceeded (${maxBuffer} bytes)`), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          killed: true,
          ...makeOutput(),
        }))
      }
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stderrBytes += buffer.length
      stderrChunks.push(buffer)
      if (stderrBytes > maxBuffer) {
        child.kill('SIGKILL')
        fail(Object.assign(new Error(`stderr maxBuffer length exceeded (${maxBuffer} bytes)`), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          killed: true,
          ...makeOutput(),
        }))
      }
    })
    child.on('error', (error: unknown) => {
      fail(Object.assign(toError(error), { killed: child.killed, ...makeOutput() }))
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      if (code === 0 && signal === null) {
        settled = true
        cleanup()
        resolve(makeOutput())
        return
      }
      const output = makeOutput()
      const detail = typeof output.stderr === 'string' ? output.stderr.trim() : ''
      const message = detail.length > 0
        ? `Command failed: ${command} ${args.join(' ')}\n${detail}`
        : `Command failed: ${command} ${args.join(' ')}`
      fail(Object.assign(new Error(message), {
        code,
        killed: child.killed,
        signal,
        cmd: [command, ...args].join(' '),
        ...output,
      }))
    })

    if (timeout > 0) {
      timer = setTimeout(() => {
        timer = undefined
        child.kill('SIGKILL')
        fail(Object.assign(new Error(`Command failed: ${command} ${args.join(' ')} (timed out after ${timeout} ms)`), {
          code: 'ETIMEDOUT',
          killed: true,
          signal: 'SIGKILL',
          cmd: [command, ...args].join(' '),
          ...makeOutput(),
        }))
      }, timeout)
      timer.unref?.()
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) queueMicrotask(onAbort)
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
  })

  return attachExecFile(promise, child)
}

/**
 * Build the `node:child_process`-shaped adapter for one workspace target.
 * `spawn` delegates to `target.subprocess.spawn`; `execFile` buffers piped
 * stdout/stderr from that handle (default encoding `utf8`, default maxBuffer
 * 1 MiB per stream, optional timeout/signal termination).
 */
export function createChildProcessAdapter(
  target: Pick<WorkspaceTarget, 'subprocess' | 'root' | 'platform'>,
): ChildProcessAdapter {
  return {
    spawn(command: string, args?: readonly string[], options?: ChildProcessSpawnOptions): unknown {
      return createSpawn(target, command, args, options)
    },
    execFile(command: string, args?: readonly string[], options?: ChildProcessExecFileOptions): ChildProcessExecFilePromise {
      return createExecFile(target, command, args, options)
    },
  }
}
