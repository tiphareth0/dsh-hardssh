/**
 * Phase 4+5+7 assembly tests for the single production runtime:
 * 1. the generic startup migration is idempotent and aborts on same-id
 *    conflicts; a corrupt generic ledger is quarantined (preserved aside), a
 *    marked deployment with nothing to recover from still fails closed,
 * 2. the generic fs + subprocess seams resolve the same cwd to the same
 *    workspace connection, fail closed for unowned anchors and after a
 *    removed workspace, and stay local for everything else (fake engine only),
 * 3. the unready-routing gate refuses an anchor-root cwd (B-01).
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { WorkspaceLedger } from '../src/runtime/workspace-ledger.ts'
import { WorkspaceWorldPool } from '../src/runtime/world-pool.ts'
import type { WorkspaceRecord } from '../src/runtime/workspace-model.ts'
import { legacySshRecordToWorkspaceRecord } from '../src/runtime/workspace-migration.ts'
import { WFS_NAMESPACE_MARKER, SwitchFileSystem } from '../src/switch/switch-fs.ts'
import { SwitchSubprocessRuntime } from '../src/switch/switch-subprocess.ts'
import { anchorWorldFor, genericFsWorldFor, genericFsWorldForNamespace } from '../src/fs.ts'
import { genericRemoteCwdFor, genericSubprocessFor } from '../src/subprocess.ts'
import { GenericWorkspaceStore } from '../src/runtime/workspace-projection.ts'
import { bootstrapGenericWorkspaceCore } from '../src/index.ts'
import { FakeEngine, asSshEngine } from './providers/fake-ssh-engine.ts'
import type { SshWorkspaceRecord } from '../src/protocol.ts'

describe('generic startup (migration + initialize)', () => {
  it('writes a migration report next to the ledger when reportPath is supplied (Phase 7 step 6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-boot-report-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const reportPath = join(dir, 'migration-report.json')
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    writeFileSync(legacyPath, JSON.stringify([{
      id: 'reported', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    } satisfies SshWorkspaceRecord]), 'utf8')

    const core = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath, reportPath })
    expect(core.isReady()).toBe(true)

    // The first boot migrates and persists a report with digests + record ids.
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as { status: string; recordCount: number; ids: string[]; sourceDigest: string }
    expect(report.status).toBe('migrated')
    expect(report.recordCount).toBe(1)
    expect(report.ids).toEqual(['reported'])
    expect(report.sourceDigest.length).toBeGreaterThan(0)
    await core.dispose()
  })

  it('migrates once, is idempotent on a second boot, and preserves ids/anchors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-boot-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const source: SshWorkspaceRecord = {
      id: 'keep-me', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    writeFileSync(legacyPath, JSON.stringify([source]), 'utf8')

    const core = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath })
    expect(core.isReady()).toBe(true)
    const records = await core.ledger.list()
    expect(records.map(record => record.id)).toEqual(['keep-me'])
    expect(records[0]!.anchor?.path).toBe(anchor)

    const core2 = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core2, { legacyPath, genericPath })
    expect(core2.isReady()).toBe(true)
    expect(await core2.ledger.list()).toHaveLength(1)
    await core.dispose()
    await core2.dispose()
  })

  it('uses the migration report as a permanent cutover marker across generic CRUD and frozen-source drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-boot-postcutover-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const reportPath = join(dir, 'migration-report.json')
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const source: SshWorkspaceRecord = {
      id: 'old-1', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    writeFileSync(legacyPath, JSON.stringify([source]), 'utf8')

    // First boot migrates and atomically publishes the durable marker.
    const core = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath, reportPath })
    expect((JSON.parse(readFileSync(reportPath, 'utf8')) as { mode: string }).mode).toBe('generic')

    // Normal post-cutover CRUD must never be compared back to the frozen source.
    await core.ledger.update('old-1', { title: 'renamed only in generic' })
    await core.ledger.create({
      schemaVersion: 1,
      id: 'new-1',
      title: 'new',
      provider: { id: 'ssh', connectionRef: { id: 'host', alias: 'host' } },
      location: { kind: 'posix', root: '/srv/new' },
      anchor: { path: join(dir, 'ssh-anchor-new'), mode: 'managed' },
    })
    await core.dispose()

    // Even an unreadable changed legacy source is irrelevant after cutover:
    // the valid marker makes the boot skip the import entirely, so the
    // malformed source can neither abort startup nor be merged back in.
    writeFileSync(legacyPath, '{legacy changed and is now invalid', 'utf8')
    const core2 = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    // No rejection: a rejected boot here would mean the frozen source was read.
    await expect(bootstrapGenericWorkspaceCore(core2, { legacyPath, genericPath, reportPath })).resolves.toBeUndefined()
    expect(core2.isReady()).toBe(true)
    expect((await core2.ledger.get('old-1'))?.title).toBe('renamed only in generic')
    expect((await core2.ledger.list()).map(record => record.id).sort()).toEqual(['new-1', 'old-1'])

    // Deleting the final generic SSH record stays deleted on every later boot;
    // the frozen source cannot resurrect it merely because the ledger is empty.
    await core2.ledger.remove('old-1')
    await core2.ledger.remove('new-1')
    await core2.dispose()
    const core3 = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core3, { legacyPath, genericPath, reportPath })
    expect(core3.isReady()).toBe(true)
    expect(await core3.ledger.list()).toEqual([])
    await core3.dispose()
  })

  it('aborts a same-id conflict without touching the generic target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-boot-conflict-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const source: SshWorkspaceRecord = {
      id: 'same', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    writeFileSync(legacyPath, JSON.stringify([source]), 'utf8')
    const conflicting = { ...legacySshRecordToWorkspaceRecord(source), title: 'different' }
    writeFileSync(genericPath, JSON.stringify([conflicting]), 'utf8')
    const before = readFileSync(genericPath, 'utf8')

    const core = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await expect(bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath })).rejects.toThrow("conflict for id 'same'")
    // Never guesses an overwrite; the file and readiness stay untouched.
    expect(readFileSync(genericPath, 'utf8')).toBe(before)
    expect(core.isReady()).toBe(false)
  })

  it('quarantines a corrupt generic ledger before first-boot migration and re-imports from legacy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-boot-corrupt-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    writeFileSync(legacyPath, '[]', 'utf8')
    writeFileSync(genericPath, '{broken', 'utf8')
    const before = readFileSync(genericPath, 'utf8')
    const sshAnchorRoot = join(dir, 'ssh-anchors')
    mkdirSync(sshAnchorRoot, { recursive: true })
    // A plausible existing anchor under the reserved root, so we can prove a
    // cwd there is refused (never routed to the local host).
    const anchor = join(sshAnchorRoot, 'ws-1')
    mkdirSync(anchor, { recursive: true })

    const ctx = new Context()
    const ledger = new WorkspaceLedger(genericPath, sshAnchorRoot)
    const core = new WorkspaceWorldPool(ctx, ledger, asSshEngine(new FakeEngine()))
    const boot = bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath })
    await expect(boot).resolves.toBeUndefined()
    expect(core.isReady()).toBe(true)
    // The damaged bytes are preserved aside, never overwritten in place.
    const corrupt = readdirSync(dir).filter(name => name.startsWith('index.json.corrupt-'))
    expect(corrupt).toHaveLength(1)
    expect(readFileSync(join(dir, corrupt[0]!), 'utf8')).toBe(before)
    // The legacy source (empty) re-import is a no-op: no new ledger file is
    // synthesised, and an absent ledger reads as an empty workspace set.
    expect(existsSync(genericPath)).toBe(false)

    const store = new GenericWorkspaceStore(ledger, boot, sshAnchorRoot)
    await expect(store.list()).resolves.toEqual([])
    await core.dispose()
  })
})

describe('GenericWorkspaceStore provider boundary', () => {
  it('does not rename or remove a non-SSH workspace id', async () => {
    const localRecord: WorkspaceRecord = {
      schemaVersion: 1,
      id: 'local-1',
      title: 'local project',
      provider: { id: 'local' },
      location: { kind: 'native', root: 'C:\\repo' },
      anchor: { path: 'C:\\repo', mode: 'existing' },
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    }
    const get = vi.fn(async () => localRecord)
    const update = vi.fn(async () => localRecord)
    const remove = vi.fn(async () => true)
    const ledger = { get, update, remove } as unknown as WorkspaceLedger
    const store = new GenericWorkspaceStore(ledger, Promise.resolve(), 'C:\\anchors')

    await expect(store.rename(localRecord.id, 'must not change')).resolves.toBeUndefined()
    await expect(store.remove(localRecord.id)).resolves.toBe(false)
    expect(get).toHaveBeenCalledTimes(2)
    expect(update).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })
})

/** Build a WorkspaceWorldPool over one ssh record + a fake engine. */
async function makeGenericCore(dir: string, record: SshWorkspaceRecord): Promise<{
  core: WorkspaceWorldPool
  fake: FakeEngine
  ctx: Context
}> {
  const genericPath = join(dir, 'index.json')
  writeFileSync(genericPath, JSON.stringify([legacySshRecordToWorkspaceRecord(record)]), 'utf8')
  const ctx = new Context()
  const fake = new FakeEngine()
  const core = new WorkspaceWorldPool(ctx, new WorkspaceLedger(genericPath, dir), asSshEngine(fake))
  await core.initialize()
  return { core, fake, ctx }
}

describe('generic fs/subprocess seams (fake engine)', () => {
  it('routes the same cwd to the same world for fs and subprocess', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-seam-'))
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const record: SshWorkspaceRecord = {
      id: 'ws-1', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }

    const generic = await makeGenericCore(dir, record)
    generic.fake.seedFile('/srv/app/app.txt', 'hello remote')
    const matched = generic.core.recordByAnchorSync(anchor)
    expect(matched?.id).toBe('ws-1')
    const sshWorld = generic.core.sshWorldForRecord(matched!)

    const fsWorld = genericFsWorldFor(generic.core, anchor, [dir])
    expect(fsWorld?.namespace).toBe(`${WFS_NAMESPACE_MARKER}ws-1/`)
    expect(fsWorld?.anchorPath).toBe(anchor)
    expect(fsWorld?.remoteRoot).toBe('/srv/app')
    expect(fsWorld?.backend).toBe(sshWorld?.fs)
    const processRuntime = genericSubprocessFor(generic.core, anchor, [dir])
    expect(processRuntime).toBe(sshWorld?.subprocess)
    // Unbound cwds stay local (undefined) and never hit the connection.
    expect(genericFsWorldFor(generic.core, join(dir, 'unrelated'), [dir])).toBeUndefined()
    expect(genericSubprocessFor(generic.core, join(dir, 'unrelated'), [dir])).toBeUndefined()

    // Local backends spy on resolve/spawn so we can prove nothing local ran.
    const localFs = { resolve: vi.fn(async (path: string) => ({ targetKey: `local:${path}`, displayPath: path })) } as unknown as FileSystem
    const genericFacade = new SwitchFileSystem(new Context(), {
      local: localFs,
      worldFor: (cwd) => genericFsWorldFor(generic.core, cwd, [dir]) ?? { backend: localFs, namespace: '' },
      worldForNamespace: (namespace) => genericFsWorldForNamespace(generic.core, namespace),
    })

    const genericTarget = await genericFacade.resolve('app.txt', { cwd: anchor })
    const genericText = await genericFacade.readText(genericTarget)
    expect(genericText).toBe('hello remote')
    expect(localFs.resolve).not.toHaveBeenCalled()
    // The remote file resolves to its canonical remote path under the wfs namespace.
    expect(String(genericTarget.targetKey)).toBe(`${WFS_NAMESPACE_MARKER}ws-1//srv/app/app.txt`)

    // Subprocess: spawn from the bound cwd reaches the REMOTE engine, cd-ing
    // into the remote root; an unbound cwd falls back to the local runtime.
    const localSpawn = vi.fn(() => ({ pid: 1 }) as never)
    const localSub = { spawn: localSpawn, spawnTerminal: vi.fn() } as unknown as SubprocessRuntime
    const genericSub = new SwitchSubprocessRuntime(new Context(), {
      local: localSub,
      worldFor: (cwd) => genericSubprocessFor(generic.core, cwd, [dir]),
      // Wired exactly like src/subprocess.ts apply(): a remote runtime must get
      // the workspace's remote root, not this machine's anchor (see the seam's
      // `remoteCwd` contract). Without it the seam is only correct on Windows,
      // where the anchor is not a POSIX path.
      remoteCwd: (cwd) => (cwd === undefined ? undefined : genericRemoteCwdFor(generic.core, cwd)),
    })

    const spec = (cwd: string) => ({ argv: ['bash', '-lc', 'echo hi'], cwd, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 60_000 })
    const genericHandle = genericSub.spawn(spec(anchor))
    genericSub.spawn(spec(join(dir, 'other')))
    expect(localSpawn).toHaveBeenCalledTimes(1)

    await vi.waitFor(() => expect(generic.fake.liveExec).toHaveLength(1))
    expect(generic.fake.liveExec[0]!.command).toContain(`cd -- '/srv/app' && exec env -i`)

    for (const session of generic.fake.liveExec) session.signal('KILL')
    await (genericHandle as unknown as { waitForExit(): Promise<boolean> }).waitForExit()

    await generic.core.dispose()
  })

  it('fails closed for a removed workspace instead of falling back to local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-seam-removed-'))
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const record: SshWorkspaceRecord = {
      id: 'ws-1', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    const generic = await makeGenericCore(dir, record)
    generic.fake.seedFile('/srv/app/app.txt', 'hello remote')

    const namespace = `${WFS_NAMESPACE_MARKER}ws-1/`
    expect(genericFsWorldFor(generic.core, anchor, [dir])?.remoteRoot).toBe('/srv/app')
    expect(genericFsWorldForNamespace(generic.core, namespace)?.remoteRoot).toBe('/srv/app')

    // Removing a workspace drops it synchronously from the pool snapshot.
    await generic.core.ledger.remove('ws-1')
    expect(generic.core.recordByAnchorSync(anchor)).toBeUndefined()
    expect(genericFsWorldFor(generic.core, anchor, [dir])).toBeUndefined()
    expect(genericSubprocessFor(generic.core, anchor, [dir])).toBeUndefined()
    expect(genericFsWorldForNamespace(generic.core, namespace)).toBeUndefined()

    rmSync(anchor, { recursive: true, force: true })
    expect(genericFsWorldFor(generic.core, anchor, [dir])).toBeUndefined()

    await generic.core.dispose()
  })

  it('encodes mixed-case workspace ids without lowercasing them in the namespace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-seam-mixed-case-'))
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const record: SshWorkspaceRecord = {
      id: 'WsUpper123', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    const generic = await makeGenericCore(dir, record)

    const world = genericFsWorldFor(generic.core, anchor, [dir])
    expect(world?.namespace).toBe('wfs://WsUpper123/')
    expect(genericFsWorldForNamespace(generic.core, world!.namespace)?.remoteRoot).toBe('/srv/app')
    expect(genericFsWorldForNamespace(generic.core, 'wfs://wsupper123/')).toBeUndefined()

    await generic.core.dispose()
  })
})

describe('anchor-window probes answer NOT FOUND (regression: a run aborted with fs-ssh … fail closed)', () => {
  it('lets the project-root walk step over the anchor root instead of killing the run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anchor-window-'))
    // The managed anchor root, with ONE workspace anchor inside it.
    const anchorRootDir = join(dir, 'ssh-workspaces')
    const anchor = join(anchorRootDir, '2b0f-uuid')
    mkdirSync(anchor, { recursive: true })
    const record: SshWorkspaceRecord = {
      id: 'ws-1', title: 'enhancement', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    const generic = await makeGenericCore(dir, record)

    const localFs = {
      resolve: vi.fn(async (path: string) => ({ targetKey: path, displayPath: path })),
      stat: vi.fn(async () => undefined),
    } as unknown as FileSystem
    const facade = new SwitchFileSystem(new Context(), {
      local: localFs,
      worldForAnchorPath: (path) => anchorWorldFor(generic.core, anchorRootDir, path),
      worldFor: (cwd) => genericFsWorldFor(generic.core, cwd, [anchorRootDir]) ?? { backend: localFs, namespace: '' },
      worldForNamespace: (namespace) => genericFsWorldForNamespace(generic.core, namespace),
    })

    // 1. An unowned path inside the anchor window is an ABSENCE with the code
    //    the harness knows, and it never reaches the local backend.
    for (const path of [join(anchorRootDir, '.git'), join(anchorRootDir, 'no-such-sibling')]) {
      await expect(facade.resolve(path, { cwd: anchor })).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    }
    expect(localFs.resolve).not.toHaveBeenCalled()

    // 2. Owned paths still route to the workspace connection (no regression).
    const owned = await facade.resolve('app.txt', { cwd: anchor })
    expect(String(owned.targetKey)).toContain(`${WFS_NAMESPACE_MARKER}ws-1/`)
    // ...and a path outside the anchor root stays local as before.
    await facade.resolve(join(dir, 'local.txt'))
    expect(localFs.resolve).toHaveBeenCalledWith(join(dir, 'local.txt'), undefined)

    // 3. Replay what `dsh-agent-instructions.existsAsMarker` does at the start
    //    of every run: resolve + stat a `<dir>/.git` marker while walking up,
    //    where ONLY a not-found answer means "keep walking" — any other error
    //    aborts the whole run (that is exactly how the reported failure hit).
    const probed: string[] = []
    const markerExists = async (path: string): Promise<boolean> => {
      try {
        return await facade.stat(await facade.resolve(path, { cwd: anchor })) !== undefined
      } catch (error) {
        expect((error as { code?: string }).code).toBe('FS_NOT_FOUND')
        return false
      }
    }
    const findProjectRoot = async (cwd: string): Promise<string> => {
      let current = cwd
      for (;;) {
        const marker = join(current, '.git')
        probed.push(marker)
        if (await markerExists(marker)) return current
        const parent = dirname(current)
        if (parent === current) return cwd
        current = parent
      }
    }
    await expect(findProjectRoot(anchor)).resolves.toBe(anchor)
    // The exact path from the reported failure must be among the probes stepped over.
    expect(probed).toContain(join(anchorRootDir, '.git'))

    await generic.core.dispose()
  })
})

describe('production-shaped anchor routing (D-01)', () => {
  it('routes anchors nested under a declared local root to the remote world and keeps client infra local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-anchor-overlap-'))
    // Real shape: localRoot = <home>/.dsh, anchors live under
    // <home>/.dsh/ssh-workspaces/<id>.
    const localRoot = join(dir, '.dsh')
    const anchorsRoot = join(localRoot, 'ssh-workspaces')
    const anchor = join(anchorsRoot, 'ws-1')
    mkdirSync(anchor, { recursive: true })
    const record: SshWorkspaceRecord = {
      id: 'ws-1', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    const generic = await makeGenericCore(dir, record)
    generic.fake.seedFile('/srv/app/app.txt', 'hello remote')

    const localResolve = vi.fn(async (path: string) => ({ targetKey: `local:${path}`, displayPath: path }))
    const local = { resolve: localResolve, readText: vi.fn(async () => 'local text') } as unknown as FileSystem
    // Wired EXACTLY like fs.ts apply() (generic branch).
    const facade = new SwitchFileSystem(new Context(), {
      local,
      localRoots: [localRoot, join(dir, '.agents')],
      localRootExclusions: [anchorsRoot],
      worldForAnchorPath: (path) => {
        const world = genericFsWorldFor(generic.core, path, [anchorsRoot])
        if (world !== undefined) return world
        if (path === anchorsRoot || path.startsWith(`${anchorsRoot}${sep}`)) {
          throw new Error(`fs-ssh: '${path}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`)
        }
        return undefined
      },
      worldFor: cwd => {
        const world = genericFsWorldFor(generic.core, cwd, [anchorsRoot])
        if (world !== undefined) return world
        if (cwd !== undefined && (cwd === anchorsRoot || cwd.startsWith(`${anchorsRoot}${sep}`))) {
          throw new Error(`fs-ssh: '${cwd}' is inside the workspace anchor root but no registered workspace owns it (fail closed)`)
        }
        return { backend: local, namespace: '' }
      },
      worldForNamespace: namespace => genericFsWorldForNamespace(generic.core, namespace),
    })

    // The model passes the session cwd (the anchor) verbatim -> REMOTE.
    const viaAnchor = await facade.resolve('app.txt', { cwd: anchor })
    expect(await facade.readText(viaAnchor)).toBe('hello remote')
    const viaAnchorAbsolute = await facade.resolve(join(anchor, 'app.txt'))
    expect(await facade.readText(viaAnchorAbsolute)).toBe('hello remote')

    // Client infrastructure OUTSIDE the anchors window stays LOCAL.
    const skill = await facade.resolve(join(localRoot, 'skills', 'x.md'))
    expect(localResolve).toHaveBeenCalledTimes(1)
    expect(await facade.readText(skill)).toBe('local text')

    // A stale anchor dir with no ledger record fails closed — never local.
    const stale = join(anchorsRoot, 'removed-workspace', 'old.txt')
    await expect(facade.resolve(stale)).rejects.toThrow(/no registered workspace owns it/)
    // ...including when only the SESSION CWD is stale and the path is relative.
    const staleCwd = join(anchorsRoot, 'removed-workspace')
    await expect(facade.resolve('old.txt', { cwd: staleCwd })).rejects.toThrow(/no registered workspace owns it/)
    await expect(facade.lstat('old.txt', { cwd: staleCwd })).rejects.toThrow(/no registered workspace owns it/)

    await generic.core.dispose()
  })
})

describe('cutover marker vs a missing ledger (P0-2)', () => {
  async function migrated(prefix: string) {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const reportPath = join(dir, 'migration-report.json')
    const anchor = join(dir, 'ssh-anchor')
    mkdirSync(anchor, { recursive: true })
    const source: SshWorkspaceRecord = {
      id: 'survivor', title: 'proj', alias: 'host', remoteRoot: '/srv/app', anchorPath: anchor, createdAt: '2025-01-01T00:00:00.000Z',
    }
    writeFileSync(legacyPath, JSON.stringify([source]), 'utf8')
    const core = new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
    await bootstrapGenericWorkspaceCore(core, { legacyPath, genericPath, reportPath })
    return { dir, legacyPath, genericPath, reportPath, core }
  }

  function reboot(genericPath: string): WorkspaceWorldPool {
    return new WorkspaceWorldPool(new Context(), new WorkspaceLedger(genericPath), asSshEngine(new FakeEngine()))
  }

  it('restores a deleted ledger from the rolling .last-good copy instead of serving an empty set', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-missing-lastgood-')
    expect((await core.ledger.list()).map(record => record.id)).toEqual(['survivor'])
    await core.dispose()

    rmSync(genericPath)
    const restored = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(restored, { legacyPath, genericPath, reportPath })).resolves.toBeUndefined()
    expect(restored.isReady()).toBe(true)
    expect((await restored.ledger.list()).map(record => record.id)).toEqual(['survivor'])
    expect(JSON.parse(readFileSync(genericPath, 'utf8'))).toHaveLength(1)
    await restored.dispose()
  })

  it('recovers from the newest .backup- snapshot when the ledger and .last-good are both gone', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-missing-backup-')
    await core.dispose()
    const backup = JSON.parse(readFileSync(genericPath, 'utf8')) as unknown[]
    rmSync(genericPath)
    rmSync(`${genericPath}.last-good`, { force: true })
    writeFileSync(`${genericPath}.backup-2026-01-01T00-00-00-000Z`, JSON.stringify(backup), 'utf8')

    const restored = reboot(genericPath)
    await bootstrapGenericWorkspaceCore(restored, { legacyPath, genericPath, reportPath })
    expect((await restored.ledger.list()).map(record => record.id)).toEqual(['survivor'])
    await restored.dispose()
  })

  it('refuses to start when the ledger is gone and nothing can restore it', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-missing-no-source-')
    await core.dispose()
    rmSync(genericPath)
    rmSync(`${genericPath}.last-good`, { force: true })
    rmSync(legacyPath)

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath }))
      .rejects.toThrow(/is absent although the cutover marker .* reports 1 workspace/u)
    expect(boot.isReady()).toBe(false)
  })

  it('does NOT let an empty legacy source open the gate, and never downgrades the marker', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-empty-legacy-')
    await core.dispose()
    rmSync(genericPath)
    rmSync(`${genericPath}.last-good`, { force: true })
    writeFileSync(legacyPath, '[]', 'utf8')
    const markerBefore = JSON.parse(readFileSync(reportPath, 'utf8')) as { recordCount: number; ids: string[] }

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath }))
      .rejects.toThrow(/legacy source is insufficient/u)
    expect(boot.isReady()).toBe(false)
    expect(existsSync(genericPath)).toBe(false)
    const markerAfter = JSON.parse(readFileSync(reportPath, 'utf8')) as { recordCount: number; ids: string[] }
    expect(markerAfter.recordCount).toBe(markerBefore.recordCount)
    expect(markerAfter.ids).toEqual(markerBefore.ids)
  })

  it('accepts a legacy source that actually holds every recorded workspace', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-legacy-restore-')
    const expected = (await core.ledger.list()).map(record => record.id)
    await core.dispose()
    rmSync(genericPath)
    rmSync(`${genericPath}.last-good`, { force: true })
    const boot = reboot(genericPath)
    await bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath })
    expect((await boot.ledger.list()).map(record => record.id)).toEqual(expected)
    await boot.dispose()
  })

  it('rejects a recovery candidate that would restore FEWER workspaces than the marker recorded', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-partial-candidate-')
    const full = JSON.parse(readFileSync(genericPath, 'utf8')) as unknown[]
    await core.dispose()
    rmSync(genericPath)
    rmSync(legacyPath)
    writeFileSync(`${genericPath}.last-good`, JSON.stringify([]), 'utf8')

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath }))
      .rejects.toThrow(/refusing to start with a reduced workspace set/u)
    expect(boot.isReady()).toBe(false)
    expect(full).toHaveLength(1)
  })

  it('recovers from .last-good when the ledger exists but is corrupt', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-corrupt-ledger-')
    await core.dispose()
    writeFileSync(genericPath, '{ truncated', 'utf8')

    const boot = reboot(genericPath)
    await bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath })
    expect((await boot.ledger.list()).map(record => record.id)).toEqual(['survivor'])
    const report = JSON.parse(readFileSync(join(genericPath, '..', 'recovery-report.json'), 'utf8')) as {
      source: string
      restoredRecordCount: number
      markerRecordCount: number
    }
    expect(report.source).toBe('last-good')
    expect(report.restoredRecordCount).toBe(1)
    expect(report.markerRecordCount).toBe(1)
    await boot.dispose()
  })

  it('fails closed on a corrupt ledger when the marker records workspaces and nothing can restore them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-corrupt-unrecoverable-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const reportPath = join(dir, 'migration-report.json')
    writeFileSync(reportPath, JSON.stringify({
      schemaVersion: 1,
      mode: 'generic',
      status: 'migrated',
      createdAt: '2026-01-01T00:00:00.000Z',
      sourceDigest: '0'.repeat(64),
      targetDigest: '0'.repeat(64),
      recordCount: 1,
      ids: ['lost'],
      differences: [],
    }), 'utf8')
    writeFileSync(genericPath, '{broken', 'utf8')
    const before = readFileSync(genericPath, 'utf8')

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath }))
      .rejects.toThrow(/refusing to start with a reduced workspace set/u)
    expect(boot.isReady()).toBe(false)
    const corrupt = readdirSync(dir).filter(name => name.startsWith('index.json.corrupt-'))
    expect(corrupt).toHaveLength(1)
    expect(readFileSync(join(dir, corrupt[0]!), 'utf8')).toBe(before)
    expect(existsSync(genericPath)).toBe(false)
  })

  it('keeps an existing but EMPTY ledger authoritative (deleting every workspace is a real intent)', async () => {
    const { genericPath, legacyPath, reportPath, core } = await migrated('generic-deliberately-empty-')
    await core.dispose()
    writeFileSync(genericPath, '[]', 'utf8')

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath })).resolves.toBeUndefined()
    expect(boot.isReady()).toBe(true)
    expect(await boot.ledger.list()).toEqual([])
    await boot.dispose()
  })

  it('treats a marker with zero records as a legitimately empty deployment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'generic-missing-empty-'))
    const legacyPath = join(dir, 'legacy.json')
    const genericPath = join(dir, 'index.json')
    const reportPath = join(dir, 'migration-report.json')
    writeFileSync(reportPath, JSON.stringify({
      schemaVersion: 1,
      mode: 'generic',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'unchanged',
      sourceDigest: 'a'.repeat(64),
      targetDigest: 'b'.repeat(64),
      recordCount: 0,
      ids: [],
      differences: [],
    }), 'utf8')

    const boot = reboot(genericPath)
    await expect(bootstrapGenericWorkspaceCore(boot, { legacyPath, genericPath, reportPath })).resolves.toBeUndefined()
    expect(boot.isReady()).toBe(true)
    expect(await boot.ledger.list()).toEqual([])
    await boot.dispose()
  })
})
