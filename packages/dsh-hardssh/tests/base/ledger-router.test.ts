/**
 * LedgerWorkspaceRouter tests: generic routing over the ledger + registry,
 * proving the switch facades can be driven purely through the base without
 * any SSH branch. Uses the LOCAL provider as the concrete backing — a
 * non-SSH provider routed through the same machinery the SSH provider uses.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceProviderRegistry } from '../../src/runtime/workspace-registry.ts'
import { WorkspaceLedger } from '../../src/runtime/workspace-ledger.ts'
import { LedgerWorkspaceRouter } from '../../src/runtime/workspace-connection-manager.ts'
import type { WorkspaceRecord } from '../../src/runtime/workspace-model.ts'
import { WORKSPACE_PROVIDER_API_VERSION, type WorkspaceProvider } from '../../src/runtime/workspace-model.ts'

function stubProvider(): WorkspaceProvider {
  return {
    manifest: {
      id: 'local',
      version: '1.0.0',
      apiVersion: WORKSPACE_PROVIDER_API_VERSION,
      displayName: 'Stub local',
      capabilities: [],
    },
    validate() {},
    async open(record) {
      return {
        workspaceId: record.id,
        providerId: record.provider.id,
        get: () => undefined,
        status: () => 'ready',
        close: async () => {},
      }
    },
  }
}

function recordIn(dir: string, id: string): WorkspaceRecord {
  return {
    schemaVersion: 1,
    id,
    title: `ws ${id}`,
    provider: { id: 'local' },
    location: { kind: 'native', root: dir },
      anchor: { path: join(dir, `anchor-${id}`), mode: 'managed' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

  describe('LedgerWorkspaceRouter', () => {
    it('isolates one workspace that fails to open during initialization and still becomes ready', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'router-degraded-'))
      const ledger = new WorkspaceLedger(join(dir, 'ledger.json'), join(dir, 'anchors'))
      const providers = new WorkspaceProviderRegistry()
      providers.register(stubProvider())
      const flaky: WorkspaceProvider = {
        manifest: {
          id: 'flaky',
          version: '1.0.0',
          apiVersion: WORKSPACE_PROVIDER_API_VERSION,
          displayName: 'Flaky',
          capabilities: [],
        },
        validate(record) {
          if (record.id === 'bad') throw new Error('bad workspace root')
        },
        open() { throw new Error('open should not run for the rejected record') },
      }
      providers.register(flaky)
      const good = recordIn(dir, 'good')
      await ledger.create(good)
      const bad = { ...recordIn(dir, 'bad'), provider: { id: 'flaky' } }
      await ledger.create(bad)

      const warn = vi.fn()
      const router = new LedgerWorkspaceRouter(ledger, providers, { logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() } })
      await expect(router.initialize()).resolves.toBeUndefined()
      expect(router.isReady()).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("workspace 'bad' could not be opened"))
      // The healthy workspace routes normally; the bad one is simply absent.
      expect(router.fromAnchor(good.anchor!.path)?.workspaceId).toBe('good')
      expect(router.fromNamespace('wfs://bad/x')).toBeUndefined()
      await router.closeAll()
    })

  it('routes a namespaced key to the owning connection (wfs format)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-'))
    const ledger = new WorkspaceLedger(join(dir, 'ledger.json'), join(dir, 'anchors'))
    const providers = new WorkspaceProviderRegistry()
    providers.register(stubProvider())
    await ledger.create(recordIn(dir, 'ws-1'))

    const router = new LedgerWorkspaceRouter(ledger, providers)

    // initialize() owns persisted preopen and readiness in provider API v2.
    await router.initialize()

    // Explicit wfs:// namespace resolves.
    const resolution = router.fromNamespace('wfs://ws-1/src/index.ts')
    expect(resolution).toBeDefined()
    expect(resolution?.connection.workspaceId).toBe('ws-1')
    expect(resolution?.rawKey).toBe('/src/index.ts')

    // Legacy ssh: form resolves through the same codec (compat window).
    const legacy = router.fromNamespace('ssh:ws-1:/old/path')
    expect(legacy).toBeDefined()
    expect(legacy?.connection.workspaceId).toBe('ws-1')

    // Unknown workspace fails closed.
    expect(router.fromNamespace('wfs://ghost/x')).toBeUndefined()
  })

  it('routes a session cwd inside an anchor to the owning connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-'))
    const ledger = new WorkspaceLedger(join(dir, 'ledger.json'), join(dir, 'anchors'))
    const providers = new WorkspaceProviderRegistry()
    providers.register(stubProvider())
    const record = recordIn(dir, 'ws-2')
    await ledger.create(record)
    await ledger.load()

    const router = new LedgerWorkspaceRouter(ledger, providers)
    await router.initialize()

    const connection = router.fromAnchor(record.anchor!.path)
    expect(connection?.workspaceId).toBe('ws-2')
    // Unbound cwd resolves to nothing (local fallback handled by the facade).
    expect(router.fromAnchor('/somewhere/else')).toBeUndefined()
  })
})
