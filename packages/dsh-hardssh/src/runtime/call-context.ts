/**
 * Ambient workspace context for internal/plugin calls that cannot pass a cwd
 * (e.g. `ctx.fs.resolve('/srv/repo/a.ts')` inside a bound tool execution).
 * @module dsh-hardssh/runtime/call-context
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const workspaceContext = new AsyncLocalStorage<string>()

/** Run `fn` with `workspaceId` bound as the ambient workspace. */
export function runWithWorkspace<T>(workspaceId: string, fn: () => T): T {
  return workspaceContext.run(workspaceId, fn)
}

/** The ambient workspace id, or undefined outside a bound execution. */
export function currentAmbientWorkspaceId(): string | undefined {
  return workspaceContext.getStore()
}

/** Bind a workspace for an async callback and always restore the prior context. */
export function withWorkspace<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  return workspaceContext.run(workspaceId, fn)
}
