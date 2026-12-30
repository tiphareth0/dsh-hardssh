/**
 * Shared SSH connection-status store. One 3s poll is shared by the sidebar
 * badge wiring and the workspace manager panel; both read the same snapshot
 * through useSyncExternalStore/subscribe.
 */

import { useEffect, useSyncExternalStore } from 'react'
import type { SshApi } from './ssh/api.ts'

export const CONNECTION_STATUS_POLL_MS = 3_000

export interface ConnectionStatusSnapshot {
  /** null means unavailable/unknown (initial load or read failure). */
  connected: ReadonlySet<string> | null
  error: string | null
  loaded: boolean
}

const INITIAL_SNAPSHOT: ConnectionStatusSnapshot = { connected: null, error: null, loaded: false }
const EMPTY_SNAPSHOT: ConnectionStatusSnapshot = { connected: new Set(), error: null, loaded: true }

function sameSet(left: ReadonlySet<string> | null, right: ReadonlySet<string> | null): boolean {
  if (left === right) return true
  if (left === null || right === null || left.size !== right.size) return false
  for (const alias of left) if (!right.has(alias)) return false
  return true
}

export class ConnectionStatusStore {
  private state: ConnectionStatusSnapshot = INITIAL_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private timer: number | undefined
  private refCount = 0
  private inFlight: Promise<void> | undefined

  constructor(private readonly api: Pick<SshApi, 'connectedAliases'>) {}

  getSnapshot = (): ConnectionStatusSnapshot => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(next: ConnectionStatusSnapshot): void {
    if (
      sameSet(this.state.connected, next.connected)
      && this.state.error === next.error
      && this.state.loaded === next.loaded
    ) return
    this.state = next
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* listener isolation */ }
    }
  }

  /** Read once. Concurrent callers share the in-flight request. */
  refresh(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight
    this.inFlight = (async () => {
      try {
        const aliases = await this.api.connectedAliases()
        this.emit({ connected: new Set(aliases), error: null, loaded: true })
      } catch (error) {
        this.emit({
          connected: null,
          error: error instanceof Error ? error.message : String(error),
          loaded: true,
        })
      } finally {
        this.inFlight = undefined
      }
    })()
    return this.inFlight
  }

  /**
   * Start (and keep alive) the shared poll. The returned callback is
   * idempotent; the timer stops when the last consumer releases.
   */
  acquire(): () => void {
    this.refCount += 1
    if (this.refCount === 1) {
      void this.refresh()
      this.timer = window.setInterval(() => { void this.refresh() }, CONNECTION_STATUS_POLL_MS)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.refCount = Math.max(0, this.refCount - 1)
      if (this.refCount === 0 && this.timer !== undefined) {
        window.clearInterval(this.timer)
        this.timer = undefined
      }
    }
  }
}

const stores = new WeakMap<object, ConnectionStatusStore>()

export function getConnectionStatusStore(
  api: Pick<SshApi, 'connectedAliases'>,
): ConnectionStatusStore {
  let store = stores.get(api)
  if (store === undefined) {
    store = new ConnectionStatusStore(api)
    stores.set(api, store)
  }
  return store
}

const noopSubscribe = (): (() => void) => () => undefined
const getEmptySnapshot = (): ConnectionStatusSnapshot => EMPTY_SNAPSHOT

/** React binding used by the workspace manager panel. */
export function useConnectionStatus(
  api: Pick<SshApi, 'connectedAliases'> | undefined,
): ConnectionStatusSnapshot {
  const store = api === undefined ? undefined : getConnectionStatusStore(api)
  useEffect(() => store?.acquire(), [store])
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? getEmptySnapshot,
    store?.getSnapshot ?? getEmptySnapshot,
  )
}
