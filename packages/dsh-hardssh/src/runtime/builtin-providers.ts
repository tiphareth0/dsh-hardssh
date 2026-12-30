/**
 * Registry of every built-in provider. The DSH runtime (and any consumer)
 * uses this to mount local + ssh providers; third-party providers register
 * the same way through the base plugin API.
 *
 * @module @tiphareth/dsh-hardssh/providers
 */

import type { WorkspaceProvider } from './workspace-model.ts'
import type { WorkspaceProviderRegistry } from './workspace-registry.ts'
import type { SshEngine } from '../ssh/engine.ts'
import type { HostStoreView } from '../core.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createSshWorkspaceProvider } from './ssh-workspace-provider.ts'

/** Register both built-in providers. Returns per-provider disposers. The
 *  Cordis context is mandatory: both providers serve only the real DSH
 *  fs/process capabilities, which need a per-workspace Cordis scope. */
export function registerBuiltinProviders(
  registry: WorkspaceProviderRegistry,
  deps: { engine?: SshEngine; hosts?: HostStoreView },
  context: Context,
): Array<() => void> {
  const disposers: Array<() => void> = []
  // SSH requires the engine; local execution is handled directly by the
  // public workspace runtime, never persisted as a remote ledger record.
  if (deps.engine !== undefined) {
    disposers.push(registry.register(createSshWorkspaceProvider(deps.engine, context)))
  }
  return disposers
}
