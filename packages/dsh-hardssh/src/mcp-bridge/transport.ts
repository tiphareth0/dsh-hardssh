/**
 * In-process MCP stdio transport backed by a workspace's `SubprocessRuntime`.
 *
 * The loose `Transport` shape mirrors `@modelcontextprotocol/sdk`'s stdio
 * transport without taking a dependency on the SDK: JSON-RPC messages are
 * newline-delimited on the remote process's stdin/stdout, and the standard
 * `onmessage` / `onerror` / `onclose` callbacks are exposed for assignment.
 *
 * @module dsh-hardssh/mcp-bridge/transport
 */
import { StringDecoder } from 'node:string_decoder'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { WorkspaceTarget } from '../runtime/types.ts'

const DEFAULT_GRACE_MS = 3_000

export interface SshStdioTransportOptions {
  command: string
  args?: readonly string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  graceMs?: number
  /** Optional tap for the remote process's stderr (logs, diagnostics). */
  onStderr?: (chunk: Buffer) => void
}

export interface McpTransportLike {
  onmessage?: (message: unknown) => void
  onerror?: (error: Error) => void
  onclose?: () => void
  start(): Promise<void>
  send(message: unknown): Promise<void>
  close(): Promise<void>
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Create a JSON-RPC stdio transport for an MCP server launched on a workspace.
 * The remote process starts lazily in `start()`; `send()` writes one
 * newline-terminated JSON message and `close()` terminates the managed range.
 */
export function createSshStdioTransport(
  target: Pick<WorkspaceTarget, 'subprocess' | 'root'>,
  options: SshStdioTransportOptions,
): McpTransportLike {
  let handle: SubprocessHandle | undefined
  let started = false
  let finished = false
  let closeRequested = false
  let closing: Promise<void> | undefined
  let buffered = ''
  let decoder = new StringDecoder('utf8')
  let stdoutFlushed = false

  const reportError = (error: unknown): void => {
    const failure = toError(error)
    try {
      transport.onerror?.(failure)
    } catch {
      // A throwing callback must not break the read loop.
    }
  }

  const dispatchLine = (line: string): void => {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
    if (trimmed.trim().length === 0) return
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch (error: unknown) {
      reportError(new Error(`mcp stdio transport: invalid JSON from remote process: ${toError(error).message}`))
      return
    }
    try {
      transport.onmessage?.(message)
    } catch (error: unknown) {
      reportError(error)
    }
  }

  const consume = (text: string): void => {
    buffered += text
    let newline = buffered.indexOf('\n')
    while (newline >= 0) {
      dispatchLine(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf('\n')
    }
  }

  const flushStdout = (): void => {
    if (stdoutFlushed) return
    stdoutFlushed = true
    consume(decoder.end())
    if (buffered.length > 0) {
      dispatchLine(buffered)
      buffered = ''
    }
  }

  const finish = (): void => {
    if (finished) return
    finished = true
    flushStdout()
    try {
      transport.onclose?.()
    } catch {
      // close callbacks are advisory
    }
  }

  const transport: McpTransportLike = {
    async start(): Promise<void> {
      if (started) return
      if (closeRequested || finished) throw new Error('mcp stdio transport: transport is closed')
      started = true
      let spawned: SubprocessHandle
      try {
        spawned = target.subprocess.spawn({
          argv: [options.command, ...(options.args ?? [])],
          cwd: options.cwd ?? target.root,
          env: options.env,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
          graceMs: options.graceMs ?? DEFAULT_GRACE_MS,
        })
      } catch (error: unknown) {
        started = false
        reportError(error)
        throw error
      }
      if (spawned.stdin === undefined || spawned.stdout === undefined) {
        const error = new Error('mcp stdio transport: remote process did not expose piped stdio')
        started = false
        reportError(error)
        try {
          spawned.terminate()
          await spawned.waitForExit()
        } catch {
          // The spawn failure is the useful error.
        }
        throw error
      }
      handle = spawned
      spawned.stdin.on('error', () => {
        // Writes racing process exit surface through send()/close().
      })
      spawned.stdout.on('data', (chunk: Buffer | string) => {
        consume(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      })
      spawned.stdout.on('end', () => { flushStdout() })
      if (spawned.stderr !== undefined) {
        spawned.stderr.on('data', (chunk: Buffer | string) => {
          options.onStderr?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
      }
      Promise.resolve(spawned.done).then(
        () => spawned.waitForExit().then(
          () => { finish() },
          (error: unknown) => { reportError(error); finish() },
        ),
        (error: unknown) => { reportError(error); finish() },
      )
    },

    async send(message: unknown): Promise<void> {
      if (!started) throw new Error('mcp stdio transport: start() must be called before send()')
      if (closeRequested || finished) throw new Error('mcp stdio transport: transport is closed')
      const stdin = handle?.stdin
      if (stdin === undefined) throw new Error('mcp stdio transport: remote stdin is not available')
      const line = `${JSON.stringify(message)}\n`
      if (stdin.write(line)) return
      await new Promise<void>((resolve, reject) => {
        const onDrain = (): void => { cleanup(); resolve() }
        const onError = (error: Error): void => { cleanup(); reject(error) }
        const onClose = (): void => { cleanup(); reject(new Error('mcp stdio transport: remote stdin closed')) }
        const cleanup = (): void => {
          stdin.off('drain', onDrain)
          stdin.off('error', onError)
          stdin.off('close', onClose)
        }
        stdin.once('drain', onDrain)
        stdin.once('error', onError)
        stdin.once('close', onClose)
      })
    },

    async close(): Promise<void> {
      if (closing !== undefined) return closing
      closeRequested = true
      const active = handle
      if (active === undefined) {
        closing = Promise.resolve()
        finish()
        return closing
      }
      closing = (async () => {
        try {
          active.terminate()
        } catch {
          // already exited
        }
        try {
          await active.waitForExit()
        } catch (error: unknown) {
          reportError(error)
        }
        finish()
      })()
      return closing
    },
  }

  return transport
}
