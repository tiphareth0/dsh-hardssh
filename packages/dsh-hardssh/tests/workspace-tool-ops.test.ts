/**
 * Bound-workspace ops (remote_ls / remote_search) over the single
 * WorkspaceWorldPool: resolves bound SSH records by anchor and drives listing,
 * glob, and grep through SshFileSystem + RemoteSearchService with root confinement.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { WorkspaceLedger } from '../src/runtime/workspace-ledger.ts'
import { WorkspaceWorldPool } from '../src/runtime/world-pool.ts'
import { GenericWorkspaceStore } from '../src/runtime/workspace-projection.ts'
import { capabilityToolOpsResolver } from '../src/workspace-tool-ops.ts'
import { FakeEngine, asSshEngine } from './providers/fake-ssh-engine.ts'

async function makeResolver(dir: string) {
  const anchor = join(dir, 'ssh-anchor')
  mkdirSync(anchor, { recursive: true })
  const genericPath = join(dir, 'index.json')
  writeFileSync(genericPath, JSON.stringify([{
    schemaVersion: 1,
    id: 'ws-tools',
    title: 'tools',
    provider: { id: 'ssh', connectionRef: { id: 'host', alias: 'host' } },
    location: { kind: 'posix', root: '/srv/app' },
    anchor: { path: anchor, mode: 'managed' },
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  }]), 'utf8')

  const ctx = new Context()
  const fake = new FakeEngine()
  fake.seedDir('/srv/app/src')
  fake.seedFile('/srv/app/src/a.ts', 'const hello = 1')
  fake.onUnknownCommand = (_alias: string, command: string) => {
    if (command.includes('grep -rInFZ')) return '/srv/app/src/a.ts:1:const hello = 1\n'
    if (command.includes('find ')) return 'f\0/srv/app/src/a.ts\0'
    return ''
  }
  const ledger = new WorkspaceLedger(genericPath)
  const pool = new WorkspaceWorldPool(ctx, ledger, asSshEngine(fake))
  await pool.initialize()

  const store = new GenericWorkspaceStore(ledger, Promise.resolve(), dir)
  const resolver = capabilityToolOpsResolver(store, pool)
  return { resolver, pool, store, anchor, fake }
}

describe('capability tool-ops resolver (WorkspaceWorldPool)', () => {
  it('lists a directory inside the root and rejects an escape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-ops-'))
    const { resolver, pool, anchor } = await makeResolver(dir)
    const bound = await resolver(anchor)
    expect(bound).not.toBeNull()

    const entries = await bound!.ops.listDir('/srv/app')
    expect(entries.map(entry => entry.name)).toContain('src')
    expect(entries.find(entry => entry.name === 'src')?.type).toBe('dir')

    await expect(bound!.ops.listDir('/srv/app-outside')).rejects.toThrow(/outside remote root/)
    await pool.dispose()
  })

  it('skips a dangling or out-of-root symlink entry instead of failing the whole listDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-ops-list-tolerance-'))
    const { resolver, pool, anchor, fake } = await makeResolver(dir)
    fake.seedFile('/srv/app/broken-link', 'x')
    fake.seedFile('/srv/app/escape-link', 'y')
    const original = fake.realpaths.bind(fake)
    fake.realpaths = async (alias, paths, signal) => {
      if (paths.includes('/srv/app/broken-link')) throw new Error('no such file: dangling symlink')
      if (paths.includes('/srv/app/escape-link')) {
        return paths.map(path => path === '/srv/app/escape-link' ? '/etc/passwd' : path)
      }
      return original(alias, paths, signal)
    }

    const bound = await resolver(anchor)
    expect(bound).not.toBeNull()
    const entries = await bound!.ops.listDir('/srv/app')
    const names = entries.map(entry => entry.name)
    expect(names).toContain('src')
    expect(names).not.toContain('broken-link')
    expect(names).not.toContain('escape-link')
    await pool.dispose()
  })

  it('runs glob and content-grep through RemoteSearchService', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-ops-'))
    const { resolver, pool, anchor } = await makeResolver(dir)
    const bound = await resolver(anchor)
    expect(bound).not.toBeNull()

    const glob = await bound!.ops.glob('src/**/*.ts')
    expect(glob.hits).toContain('/srv/app/src/a.ts')

    const grep = await bound!.ops.grep('const hello')
    expect(grep.lines).toContain('/srv/app/src/a.ts:1:const hello = 1')
    await pool.dispose()
  })

  it('opens the bound workspace by anchor and drives file ops through SshFileSystem', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tool-ops-'))
    const { pool, store, anchor, fake } = await makeResolver(dir)

    const record = await store.findByAnchor(anchor)
    expect(record?.id).toBe('ws-tools')
    expect(record?.alias).toBe('host')

    const world = pool.fsWorldFor(anchor, [dir])
    expect(world).toBeDefined()
    const fs = world!.backend

    const target = await fs.resolve('src/a.ts')
    expect(await fs.readText(target)).toBe('const hello = 1')
    expect(fake.files.get('/srv/app/src/a.ts')?.content).toBe('const hello = 1')
    const listDir = await fs.listDir(await fs.resolve('src'))
    expect(listDir.map(entry => entry.name)).toContain('a.ts')

    await expect(fs.resolve('/etc/passwd')).rejects.toThrow(/workspace\.ssh-outside-root/)
    await pool.dispose()
  })
})
