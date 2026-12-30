/**
 * Minimal client-side plugin context used by dsh-hardssh.
 *
 * DSH 0.4.0 removed `@deepseek-ai/dsh-client-runtime`, whose `ClientContext`
 * used to merge the browser services (`slots`, `locale`, `sessions`,
 * `sidebarRightTabs`, `sidebarRight`, `effect`, ...). This interface describes
 * only the slice this plugin actually touches, so the browser half stays
 * independent of the shell's internal service-declaration layout.
 *
 * @module dsh-hardssh/client/context
 */

/** Snapshot slice of `ctx.sessions.list` this plugin reads. */
export interface ClientSessionListSnapshot {
  phase: 'pending' | 'ready'
  ids: readonly string[]
  byId: Readonly<Record<string, { cwd?: string } | undefined>>
  [key: string]: unknown
}

/** The client context surface this plugin relies on. */
export interface ClientContext {
  effect(callback: () => unknown, label?: string): unknown
  get?(name: string): unknown
  slots: {
    inject(name: string, callback: () => unknown): unknown
    register(options: Record<string, unknown>, component?: unknown): unknown
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, unknown>): unknown
    getLocale?(): { active?: string }
    getSnapshot?(): { active?: string }
    subscribe(listener: () => void): () => void
  }
  sessions: {
    list: {
      subscribe(listener: () => void): () => void
      getSnapshot(): ClientSessionListSnapshot
    }
  }
  sidebarRightTabs: {
    register(definition: unknown): unknown
  }
  sidebarRight: {
    openTab(kind: string, options?: unknown): unknown
  }
}
