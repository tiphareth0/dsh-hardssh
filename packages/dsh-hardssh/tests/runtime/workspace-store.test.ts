/** M2.3: WorkspaceEntry store preserves the existing workspace ledger format. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorkspaceStore } from '../../src/runtime/workspace-store.ts'

describe('WorkspaceStore (runtime entry)', () => {
  it('creates, matches, updates and removes entries while keeping workspace ids intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-store-'))
    try {
      const store = new WorkspaceStore(join(dir, 'index.json'), join(dir, 'anchors'))
      await store.load()
      const created = await store.create({
        id: 'WsUpper123',
        title: 'demo',
        backendKind: 'ssh',
        anchorPath: join(dir, 'anchors', 'a1'),
        remoteRoot: '/srv/projects/demo-app',
        config: { alias: 'demo-host' },
      })
      expect(created).toMatchObject({ id: 'WsUpper123', backendKind: 'ssh', remoteRoot: '/srv/projects/demo-app', config: { alias: 'demo-host' } })
      expect((await store.list()).map(entry => entry.id)).toEqual(['WsUpper123'])
      expect(store.matchAnchor(join(dir, 'anchors', 'a1', 'src'))?.id).toBe('WsUpper123')
      expect(store.matchAnchor(join(dir, 'anchors', 'a1-sibling'))).toBeUndefined()

      const updated = await store.update('WsUpper123', { title: 'renamed', remoteRoot: '/srv/projects/other' })
      expect(updated).toMatchObject({ id: 'WsUpper123', title: 'renamed', remoteRoot: '/srv/projects/other' })
      expect(await store.remove('WsUpper123')).toBe(true)
      expect(await store.list()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
