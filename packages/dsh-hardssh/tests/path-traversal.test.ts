/**
 * B5: lexical path traversal + realpath denial on the switching filesystem.
 *
 * `isPathUnder` used to only replace separators; a `..` segment let a remote
 * session path (`~/.dsh/../.ssh/id_rsa`) match the `~/.dsh` local-root prefix and
 * escape into the local backend, and `lstat` checked the raw path so a relative
 * path or a symlink into the Vault directory bypassed the deny check.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isPathUnder, normalizeComparisonPath } from '../src/shared/path-utils.ts'
import { SwitchFileSystem, type WorkspaceWorld } from '../src/switch/switch-fs.ts'
import type { FileSystem } from '@deepseek-ai/dsh-fs'

const created: string[] = []
afterEach(() => { for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('B5: normalizeComparisonPath / isPathUnder', () => {
  it('resolves dot segments and Windows drive roots', () => {
    expect(normalizeComparisonPath('C:\\Users\\a\\..\\b')).toBe('c:/Users/b')
    expect(normalizeComparisonPath('/home/u/.dsh/../.ssh/id_rsa')).toBe('/home/u/.ssh/id_rsa')
    expect(isPathUnder('C:\\', 'c:\\Users\\a')).toBe(true)
    expect(isPathUnder('C:\\Users\\a', 'c:\\Users\\a\\..\\b')).toBe(false)
    expect(isPathUnder('/home/u/.dsh', '/home/u/.dsh/../.ssh/id_rsa')).toBe(false)
  })
})

describe('B5: remote session does not escape localRoots through ..', () => {
  it('routes ~/.dsh/../.ssh/id_rsa to the remote backend, not local', async () => {
    const local = { resolve: vi.fn(async () => ({ targetKey: 'local-key' as never, displayPath: 'local' })) } as unknown as FileSystem
    const remote = { resolve: vi.fn(async () => ({ targetKey: 'remote-key' as never, displayPath: 'remote' })) } as unknown as FileSystem
    const remoteWorld: WorkspaceWorld = { backend: remote, namespace: 'wfs://w1/', anchorPath: '/anchor/w1', remoteRoot: '/remote/w1' }
    const localWorld: WorkspaceWorld = { backend: local, namespace: '' }
    const facade = new SwitchFileSystem(new Context(), {
      local,
      localRoots: ['/home/u/.dsh'],
      localRootExclusions: ['/home/u/.dsh/ssh-workspaces'],
      worldFor: (cwd) => (cwd !== undefined && cwd.startsWith('/anchor/w1') ? remoteWorld : localWorld),
      worldForNamespace: (ns) => (ns === 'wfs://w1/' ? remoteWorld : undefined),
      worldForAnchorPath: () => undefined,
    })
    // cwd is the remote workspace's anchor: the session world is remote.
    await facade.resolve('/home/u/.dsh/../.ssh/id_rsa', { cwd: '/anchor/w1' })
    expect(local.resolve).not.toHaveBeenCalled()
    expect(remote.resolve).toHaveBeenCalledTimes(1)
  })
})

describe('B5: local lstat denies traversal and symlink into the vault directory', () => {
  it('throws for <cwd>/../credentials/vault.json and a symlink to the vault', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hardssh-traversal-'))
    created.push(base)
    const dshRoot = join(base, '.dsh')
    const vaultDir = join(dshRoot, 'credentials')
    const workspace = join(base, 'workspace')
    mkdirSync(vaultDir, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(vaultDir, 'vault.json'), '{}')
    let linked = true
    try {
      symlinkSync(vaultDir, join(workspace, 'vaultlink'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // Windows without symlink privilege: the traversal case below still runs.
      linked = false
    }
    const ctx = new Context()
    const local = new LocalFileSystem(ctx.isolate('fs'), { cwd: base, diffBasisMaxBytes: 10 * 1024 * 1024 })
    const localWorld: WorkspaceWorld = { backend: local, namespace: '' }
    const facade = new SwitchFileSystem(ctx, {
      local,
      localRoots: [dshRoot],
      localRootExclusions: [join(dshRoot, 'ssh-workspaces')],
      deniedRoots: [vaultDir],
      worldFor: () => localWorld,
      worldForNamespace: () => undefined,
      worldForAnchorPath: () => undefined,
    })
    await expect(facade.lstat(join(workspace, '..', '.dsh', 'credentials', 'vault.json'), { cwd: workspace }))
      .rejects.toThrow(/protected client directory/)
    if (linked) {
      await expect(facade.lstat(join(workspace, 'vaultlink', 'vault.json'), { cwd: workspace }))
        .rejects.toThrow(/protected client directory/)
    }
  })
})
