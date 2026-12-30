import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import type { WorkspaceTarget } from '../../src/runtime/types.ts'
import {
  StagingManager,
  safeStagingBasename,
  stagingHash,
} from '../../src/sdk/staging-manager.ts'

class FakeRemoteFs {
  readonly root = '/srv/project'
  readonly files = new Map<string, { content: Buffer; version: number }>()

  setFile(path: string, content: string | Buffer, version = 1): string {
    const canonical = posix.resolve(this.root, path)
    this.files.set(canonical, {
      content: Buffer.isBuffer(content) ? content : Buffer.from(content),
      version,
    })
    return canonical
  }

  bump(path: string): void {
    const node = this.files.get(posix.resolve(this.root, path))
    if (node === undefined) throw new Error(`fake remote file missing: ${path}`)
    node.version += 1
  }

  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (opts?.signal?.aborted === true) throw new FsError('aborted', 'FS_ABORTED')
    const canonical = posix.resolve(opts?.cwd ?? this.root, path)
    if (canonical !== this.root && !canonical.startsWith(`${this.root}/`)) {
      throw new FsError(`outside workspace root: ${canonical}`, 'FS_NOT_FOUND')
    }
    return { targetKey: canonical as FsTarget['targetKey'], displayPath: canonical }
  }

  async stat(target: FsTarget) {
    const node = this.files.get(String(target.targetKey))
    if (node === undefined) return undefined
    return {
      version: `v${node.version}` as never,
      type: 'file' as const,
      size: node.content.length,
    }
  }
}

const cleanupDirs: string[] = []

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeHarness(maxTotalBytes?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hardssh-staging-'))
  cleanupDirs.push(dir)
  const remote = new FakeRemoteFs()
  const downloads: string[] = []
  const uploads: string[] = []
  const transfer = {
    async downloadFile(remotePath: string, localPath: string): Promise<void> {
      downloads.push(remotePath)
      const node = remote.files.get(posix.resolve(remote.root, remotePath))
      if (node === undefined) throw new FsError(`no such remote file: ${remotePath}`, 'FS_NOT_FOUND')
      await writeFile(localPath, node.content)
    },
    async uploadFile(localPath: string, remotePath: string): Promise<void> {
      uploads.push(remotePath)
      const canonical = posix.resolve(remote.root, remotePath)
      const content = await readFile(localPath)
      const existing = remote.files.get(canonical)
      remote.files.set(canonical, { content, version: (existing?.version ?? 0) + 1 })
    },
  }
  const target = {
    workspaceId: 'ws-test',
    root: remote.root,
    fs: remote as unknown as FileSystem,
    transfer,
  } as unknown as WorkspaceTarget
  const manager = new StagingManager(target, {
    stagingRoot: dir,
    ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
  })
  return { dir, remote, downloads, uploads, target, manager }
}

function hashOf(remotePath: string): string {
  return createHash('sha256').update(remotePath).digest('hex').slice(0, 16)
}

describe('StagingManager', () => {
  it('stages a remote file at the hashed workspace path with 0700 directories', async () => {
    const { dir, remote, downloads, manager } = await makeHarness()
    const remotePath = '/srv/project/docs/report.pdf'
    remote.setFile(remotePath, Buffer.from([0, 1, 2, 3, 4]))

    const handle = await manager.stageToLocalTemp(remotePath)
    const expectedLocal = join(dir, 'ws-test', hashOf(remotePath), 'report.pdf')
    expect(handle.localPath).toBe(expectedLocal)
    expect(handle.remotePath).toBe(remotePath)
    expect(handle.version).toBe('v1')
    expect(downloads).toEqual([remotePath])
    expect([...await readFile(expectedLocal)]).toEqual([0, 1, 2, 3, 4])
    expect(manager.listEntries()).toMatchObject([{ localPath: expectedLocal, remotePath, active: true }])

    if (process.platform !== 'win32') {
      expect((await stat(join(dir, 'ws-test', hashOf(remotePath)))).mode & 0o777).toBe(0o700)
      expect((await stat(expectedLocal)).mode & 0o777).toBe(0o600)
    }
    await handle.dispose()
    await expect(access(expectedLocal)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('hashes the raw remote path and keeps a safe basename', async () => {
    const { dir, remote, manager } = await makeHarness()
    remote.setFile('/srv/project/rel.txt', 'relative')
    const handle = await manager.stageToLocalTemp('rel.txt')
    expect(handle.localPath).toBe(join(dir, 'ws-test', hashOf('rel.txt'), 'rel.txt'))
    await expect(readFile(handle.localPath, 'utf8')).resolves.toBe('relative')
    await handle.dispose()

    expect(safeStagingBasename('/a/b/../evil.txt')).toBe('evil.txt')
    expect(safeStagingBasename('/a/..')).toBe('file')
    expect(safeStagingBasename('/a/CON')).toBe('_CON')
    expect(stagingHash('/x/y')).toHaveLength(16)
  })

  it('rejects files over maxBytes and paths outside the workspace', async () => {
    const { dir, remote, manager } = await makeHarness()
    const remotePath = '/srv/project/big.txt'
    remote.setFile(remotePath, '0123456789')
    await expect(manager.stageToLocalTemp(remotePath, { maxBytes: 5 })).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    await expect(access(join(dir, 'ws-test', hashOf(remotePath), 'big.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(manager.stageToLocalTemp('/etc/passwd')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(manager.stageToLocalTemp('/srv/project/missing.txt')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('syncBack uploads changes, checks the remote version, and can be forced', async () => {
    const { remote, uploads, manager } = await makeHarness()
    const remotePath = '/srv/project/notes.md'
    remote.setFile(remotePath, 'old')
    const handle = await manager.stageToLocalTemp(remotePath)

    await writeFile(handle.localPath, 'new')
    await expect(handle.syncBack()).resolves.toEqual({ version: 'v2' })
    expect(handle.version).toBe('v2')
    expect(remote.files.get(remotePath)?.content.toString('utf8')).toBe('new')
    expect(uploads).toEqual([remotePath])

    // Remote changes after staging: the default version check must refuse.
    remote.bump(remotePath)
    await writeFile(handle.localPath, 'local-update')
    await expect(handle.syncBack()).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(remote.files.get(remotePath)?.content.toString('utf8')).toBe('new')
    expect(uploads).toHaveLength(1)

    // checkVersion: false allows overwriting the externally changed remote file.
    await expect(handle.syncBack({ checkVersion: false })).resolves.toEqual({ version: 'v4' })
    expect(handle.version).toBe('v4')
    expect(remote.files.get(remotePath)?.content.toString('utf8')).toBe('local-update')
    expect(uploads).toHaveLength(2)
    await handle.dispose()
  })

  it('dispose removes the local file and is idempotent', async () => {
    const { remote, manager } = await makeHarness()
    remote.setFile('/srv/project/dispose.txt', 'x')
    const handle = await manager.stageToLocalTemp('/srv/project/dispose.txt')
    await handle.dispose()
    await expect(access(handle.localPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await handle.dispose()
    await expect(handle.syncBack()).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('manager.dispose removes the workspace staging tree and rejects future stages', async () => {
    const { remote, manager } = await makeHarness()
    remote.setFile('/srv/project/tree.txt', 'tree')
    const handle = await manager.stageToLocalTemp('/srv/project/tree.txt')
    await manager.dispose()
    await expect(access(handle.localPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(manager.workspaceDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await handle.dispose()
    await expect(manager.stageToLocalTemp('/srv/project/tree.txt')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('cleanup evicts least-recently-used released files', async () => {
    const { dir, manager } = await makeHarness(10)
    const makeFile = async (segments: string[], bytes: number, mtimeMs: number): Promise<string> => {
      const directory = join(dir, ...segments.slice(0, -1))
      const target = join(dir, ...segments)
      await mkdir(directory, { recursive: true })
      await writeFile(target, Buffer.alloc(bytes, 1))
      await utimes(target, new Date(mtimeMs), new Date(mtimeMs))
      return target
    }
    const oldFile = await makeFile(['ws-old', 'oldhash', 'old.bin'], 4, 1_000)
    const midFile = await makeFile(['ws-mid', 'midhash', 'mid.bin'], 4, 2_000)
    const newFile = await makeFile(['ws-new', 'newhash', 'new.bin'], 4, 3_000)

    await manager.cleanup()
    await expect(access(oldFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(midFile)).resolves.toBeUndefined()
    await expect(access(newFile)).resolves.toBeUndefined()
  })

  it('cleanup never evicts files that are still active for a handle', async () => {
    const { dir, remote, manager } = await makeHarness(8)
    remote.setFile('/srv/project/a.bin', Buffer.alloc(6, 1))
    const handleA = await manager.stageToLocalTemp('/srv/project/a.bin')

    const leftoverDir = join(dir, 'ws-old', 'oldhash')
    await mkdir(leftoverDir, { recursive: true })
    const leftover = join(leftoverDir, 'old.bin')
    await writeFile(leftover, Buffer.alloc(6, 2))
    await utimes(leftover, new Date(1_000), new Date(1_000))

    remote.setFile('/srv/project/b.bin', Buffer.alloc(3, 3))
    const handleB = await manager.stageToLocalTemp('/srv/project/b.bin')

    await expect(access(leftover)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(handleA.localPath)).resolves.toBeUndefined()
    await expect(access(handleB.localPath)).resolves.toBeUndefined()
    await handleA.dispose()
    await handleB.dispose()
  })
})
