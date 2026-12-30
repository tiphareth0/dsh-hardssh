/**
 * Bind the ambient workspace id (AsyncLocalStorage) around tool execution and
 * working-directory access so plugins that omit `cwd` still reach the remote
 * workspace instead of falling back to the local anchor path.
 *
 * @module dsh-hardssh/runtime/ambient-hooks
 */
import type { Context } from '@deepseek-ai/cordis'
import { runWithWorkspace } from './call-context.ts'

/** Minimal record lookup used by the hooks (GenericWorkspaceStore satisfies it). */
export interface AmbientWorkspaceLookup {
  findByAnchorSync(path: string): { id: string } | undefined
}

interface HookContext {
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
}

function sessionCwd(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const agent = (value as { agent?: { session?: { header?: { cwd?: string } } } }).agent
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

function payloadCwd(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const path = (value as { path?: unknown }).path
  if (typeof path === 'string' && path !== '') return path
  return sessionCwd(value)
}

/** Register both hook listeners; returns a disposer. */
export function mountAmbientWorkspaceHooks(ctx: Context, workspaces: AmbientWorkspaceLookup): () => void {
  const hooks = ctx as unknown as HookContext
  const disposers: Array<() => void> = []
  const bind = (cwd: string | undefined, next: () => unknown): unknown => {
    const record = cwd === undefined ? undefined : workspaces.findByAnchorSync(cwd)
    return record === undefined ? next() : runWithWorkspace(record.id, next as () => unknown)
  }
  try {
    // DSH 0.4.0-rc.2 dispatches `tools/execute` around `dispatchToolBody`
    // (`tools/pre-execute` finishes BEFORE tool.execute() starts).
    const dispose = hooks.on('tools/execute', ((exec: unknown, next: () => unknown) => {
      return bind(sessionCwd(exec), next)
    }) as (...args: never[]) => unknown)
    if (typeof dispose === 'function') disposers.push(dispose)
  } catch {
    // Optional hook: older hosts without the waterfall simply skip it.
  }
  try {
    const dispose = hooks.on('working-directory/access', ((payload: unknown, next: () => unknown) => {
      return bind(payloadCwd(payload), next)
    }) as (...args: never[]) => unknown)
    if (typeof dispose === 'function') disposers.push(dispose)
  } catch {
    // Optional hook.
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* already gone */ }
    }
  }
}
