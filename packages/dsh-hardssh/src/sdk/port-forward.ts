/**
 * Reference-counted port forwarding for a single SSH alias.
 *
 * One entry is kept per `${alias}:${remoteHost}:${remotePort}`. Concurrent
 * requests share the same local listener; the tunnel is closed when the last
 * handle is disposed, when a request's AbortSignal fires, or when the manager
 * itself is disposed. `dispose()` on a handle is idempotent and decrements the
 * reference count at most once.
 *
 * @module dsh-hardssh/sdk/port-forward
 */
import type { ForwardedPortHandle, ForwardPortOptions } from '../runtime/types.ts'

export interface TunnelEndpoint {
  readonly localPort: number
  readonly id?: string
  readonly localHost?: string
  /** Optional direct closer for transports that do not use `closeTunnel`. */
  close?(): void | Promise<void>
}

export interface TunnelOpenRequest {
  readonly remoteHost: string
  readonly remotePort: number
  readonly localPort?: number
}

export type OpenTunnel = (alias: string, options: TunnelOpenRequest) => Promise<TunnelEndpoint>

export interface TunnelCloseRequest {
  readonly id?: string
  readonly localPort: number
  readonly remoteHost: string
  readonly remotePort: number
}

export type CloseTunnel = (alias: string, options: TunnelCloseRequest) => void | Promise<void>

/** Structural subset of `SshEngine` used by the default adapter. */
export interface TunnelEngineLike {
  startTunnel(
    alias: string,
    options: { remotePort: number; remoteHost?: string; localPort?: number },
  ): Promise<{ id: string; localPort: number }>
  stopTunnel(id: string): boolean
  onConnectionState?(listener: (alias: string, state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected') => void): () => void
}

export interface PortForwardManagerOptions {
  alias: string
  /** Explicit tunnel opener (takes precedence over `engine`). */
  openTunnel?: OpenTunnel
  /** Explicit tunnel closer (takes precedence over `engine`). */
  closeTunnel?: CloseTunnel
  /** `SshEngine`-compatible adapter: `startTunnel` + `stopTunnel`. */
  engine?: TunnelEngineLike
  /** Loopback address exposed in handles/urls; defaults to `127.0.0.1`. */
  localHost?: string
}

interface Entry {
  readonly key: string
  readonly alias: string
  readonly remoteHost: string
  readonly remotePort: number
  refs: number
  closing: boolean
  closed: boolean
  endpoint: TunnelEndpoint | undefined
  ready: Promise<void>
  closePromise: Promise<void> | undefined
}

/** The reuse key for one forwarded remote endpoint. */
export function forwardPortKey(alias: string, remoteHost: string, remotePort: number): string {
  return `${alias}:${remoteHost}:${remotePort}`
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function validatePort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`${label} must be an integer in 1..65535`)
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export class PortForwardManager {
  readonly alias: string
  readonly localHost: string
  private readonly entries = new Map<string, Entry>()
  private readonly openTunnel: OpenTunnel
  private readonly closeTunnel: CloseTunnel | undefined
  private readonly unsubscribeState: (() => void) | undefined
  private disposed = false

  constructor(options: PortForwardManagerOptions) {
    if (options.alias.length === 0) throw new Error('PortForwardManager requires a non-empty alias')
    this.alias = options.alias
    this.localHost = options.localHost ?? '127.0.0.1'

    const engine = options.engine
    if (typeof engine?.onConnectionState === 'function') {
      this.unsubscribeState = engine.onConnectionState((changedAlias, state) => {
        if (changedAlias !== this.alias) return
        if (state === 'disconnected') this.evictFailedEntries()
      })
    }
    if (options.openTunnel !== undefined) {
      this.openTunnel = options.openTunnel
    } else if (engine !== undefined) {
      this.openTunnel = async (alias, request) => {
        const info = await engine.startTunnel(alias, {
          remotePort: request.remotePort,
          remoteHost: request.remoteHost,
          localPort: request.localPort,
        })
        return { id: info.id, localPort: info.localPort }
      }
    } else {
      throw new Error('PortForwardManager requires openTunnel or engine')
    }

    if (options.closeTunnel !== undefined) {
      this.closeTunnel = options.closeTunnel
    } else if (engine !== undefined) {
      this.closeTunnel = (_alias, request) => {
        if (request.id !== undefined) engine.stopTunnel(request.id)
      }
    } else {
      this.closeTunnel = undefined
    }
  }

  /** Number of entries currently tracked (including ones still opening). */
  get size(): number {
    return this.entries.size
  }

  /**
   * Forward `remotePort` on the manager's alias. Repeated calls for the same
   * `(alias, remoteHost, remotePort)` share one listener and increment the
   * reference count. A pre-aborted signal rejects without opening anything.
   */
  async forwardPort(remotePort: number, opts: ForwardPortOptions = {}): Promise<ForwardedPortHandle> {
    if (this.disposed) throw new Error('PortForwardManager has been disposed')
    validatePort(remotePort, 'remotePort')
    if (opts.localPort !== undefined) validatePort(opts.localPort, 'localPort')
    const signal = opts.signal
    if (signal !== undefined && isAborted(signal)) throw abortError(signal)
    const remoteHost = opts.remoteHost ?? '127.0.0.1'
    const key = forwardPortKey(this.alias, remoteHost, remotePort)

    let entry = this.entries.get(key)
    if (entry === undefined || entry.closing || entry.closed) {
      entry = this.createEntry(key, remoteHost, remotePort, opts.localPort)
    } else if (opts.localPort !== undefined && entry.endpoint !== undefined && entry.endpoint.localPort !== opts.localPort) {
      throw new Error(
        `PortForwardManager: tunnel for ${key} is already bound to localPort ${entry.endpoint.localPort}, cannot bind requested localPort ${opts.localPort}`,
      )
    }
    const selected = entry
    selected.refs += 1
    const handle = this.createHandle(selected, signal)
    try {
      await this.waitForReady(selected, signal)
    } catch (error: unknown) {
      // Do not await: when a pending open never settles, dispose's closePromise
      // still resolves eventually; the caller should observe the open error now.
      const disposePromise = handle.dispose()
      if (disposePromise !== undefined) void disposePromise.catch(() => {})
      throw error
    }
    if (signal !== undefined && isAborted(signal)) {
      await handle.dispose()
      throw abortError(signal)
    }
    return handle
  }

  /** Force-close every tunnel and reject future `forwardPort` calls. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeState?.()
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) {
      entry.refs = 0
      entry.closing = true
    }
    const results = await Promise.allSettled(entries.map(entry => this.closeEntry(entry)))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (failures.length > 0) {
      throw new AggregateError(failures, 'PortForwardManager.dispose failed')
    }
  }

  /** Drop cached tunnels when the underlying SSH transport disconnects so new
   *  callers do not receive a dead localPort. */
  private evictFailedEntries(): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      this.entries.delete(key)
      entry.closing = true
      entry.closed = true
    }
  }

  private createEntry(key: string, remoteHost: string, remotePort: number, localPort: number | undefined): Entry {
    const entry: Entry = {
      key,
      alias: this.alias,
      remoteHost,
      remotePort,
      refs: 0,
      closing: false,
      closed: false,
      endpoint: undefined,
      ready: Promise.resolve(),
      closePromise: undefined,
    }
    this.entries.set(key, entry)
    const opening = Promise.resolve()
      .then(() => this.openTunnel(this.alias, { remoteHost, remotePort, localPort }))
      .then(
        (endpoint) => {
          entry.endpoint = endpoint
          if (entry.closing || entry.refs === 0 || this.disposed) {
            return this.closeEndpoint(entry)
          }
          return undefined
        },
        (error: unknown) => {
          if (this.entries.get(key) === entry) this.entries.delete(key)
          entry.closed = true
          throw error
        },
      )
    entry.ready = opening.then(() => undefined)
    // Waiters observe the rejection through `ready`; keep stray rejections from
    // surfacing as unhandled when every waiter aborted before the open settled.
    entry.ready.catch(() => {})
    return entry
  }

  private async waitForReady(entry: Entry, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      await entry.ready
      return
    }
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(abortError(signal)) }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    try {
      await Promise.race([entry.ready, aborted])
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  private createHandle(entry: Entry, signal: AbortSignal | undefined): ForwardedPortHandle {
    let disposePromise: Promise<void> | undefined
    const dispose = (): Promise<void> => {
      if (disposePromise !== undefined) return disposePromise
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      disposePromise = this.release(entry)
      return disposePromise
    }
    const onAbort = (): void => { void dispose().catch(() => {}) }
    if (signal !== undefined) {
      if (signal.aborted) queueMicrotask(onAbort)
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const hostFor = (): string => entry.endpoint?.localHost ?? this.localHost
    const formatUrlHost = (host: string): string => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)
    return {
      get localHost(): string { return hostFor() },
      get localPort(): number { return entry.endpoint?.localPort ?? 0 },
      get url(): string { return `http://${formatUrlHost(hostFor())}:${entry.endpoint?.localPort ?? 0}` },
      dispose,
    }
  }

  private async release(entry: Entry): Promise<void> {
    if (entry.refs > 0) entry.refs -= 1
    if (entry.refs > 0) return
    entry.closing = true
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    await this.closeEntry(entry)
  }

  private closeEntry(entry: Entry): Promise<void> {
    if (entry.closed) return Promise.resolve()
    if (entry.closePromise !== undefined) return entry.closePromise
    if (entry.endpoint === undefined) {
      // The open is still in flight: close immediately after it resolves.
      entry.closePromise = entry.ready.then(
        () => this.closeEndpoint(entry),
        () => undefined,
      )
    } else {
      entry.closePromise = this.closeEndpoint(entry)
    }
    return entry.closePromise
  }

  private async closeEndpoint(entry: Entry): Promise<void> {
    if (entry.closed) return
    entry.closed = true
    const endpoint = entry.endpoint
    if (endpoint === undefined) return
    if (this.closeTunnel !== undefined) {
      await this.closeTunnel(entry.alias, {
        id: endpoint.id,
        localPort: endpoint.localPort,
        remoteHost: entry.remoteHost,
        remotePort: entry.remotePort,
      })
      return
    }
    if (endpoint.close !== undefined) {
      await endpoint.close()
      return
    }
    throw new Error('PortForwardManager has no closeTunnel implementation')
  }
}
