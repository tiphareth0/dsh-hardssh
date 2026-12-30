import { beforeEach, describe, expect, it } from 'vitest'
import { posix } from 'node:path'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsDirEntry, FsTarget } from '@deepseek-ai/dsh-fs'
import {
  createFsPromisesAdapter,
  fsErrorToNodeErrno,
} from '../../src/sdk/fs-promises-adapter.ts'

type NodeType = 'file' | 'directory' | 'symlink'

interface FakeNode {
  type: NodeType
  content?: Buffer
  target?: string
  version: string
}

/** Minimal in-memory FileSystem with parent-creating writes. */
class FakeFs {
  readonly root = '/workspace'
  readonly nodes = new Map<string, FakeNode>()
  private counter = 0

  constructor() {
    this.nodes.set('/', { type: 'directory', version: this.nextVersion() })
    this.nodes.set('/workspace', { type: 'directory', version: this.nextVersion() })
    this.setFile('/workspace/.keep', Buffer.from(''))
  }

  private nextVersion(): string {
    this.counter += 1
    return `v${this.counter}`
  }

  private canonical(path: string, cwd = this.root): string {
    return posix.resolve(cwd, path)
  }

  private target(path: string, cwd = this.root): FsTarget {
    const canonical = this.canonical(path, cwd)
    return { targetKey: canonical as FsTarget['targetKey'], displayPath: canonical }
  }

  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (opts?.signal?.aborted === true) throw new FsError('aborted', 'FS_ABORTED')
    return this.target(path, opts?.cwd)
  }

  processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  private follow(path: string): string {
    let current = path
    for (let hops = 0; hops < 8; hops += 1) {
      const node = this.nodes.get(current)
      if (node?.type !== 'symlink' || node.target === undefined) return current
      current = node.target
    }
    return current
  }

  private ensureParents(directory: string): void {
    if (directory === '/' || this.nodes.has(directory)) return
    this.ensureParents(posix.dirname(directory))
    this.nodes.set(directory, { type: 'directory', version: this.nextVersion() })
  }

  private setFile(path: string, content: Buffer): void {
    const existing = this.nodes.get(path)
    if (existing?.type === 'directory') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    this.ensureParents(posix.dirname(path))
    this.nodes.set(path, { type: 'file', content, version: this.nextVersion() })
  }

  addSymlink(path: string, target: string): void {
    this.ensureParents(posix.dirname(path))
    this.nodes.set(path, { type: 'symlink', target, version: this.nextVersion() })
  }

  async stat(target: FsTarget) {
    const node = this.nodes.get(this.follow(String(target.targetKey)))
    if (node === undefined || node.type === 'symlink') return undefined
    return {
      version: node.version as never,
      type: node.type,
      ...(node.type === 'file' ? { size: (node.content ?? Buffer.alloc(0)).length } : {}),
    }
  }

  async lstat(path: string, opts?: { cwd?: string }) {
    const node = this.nodes.get(this.canonical(path, opts?.cwd ?? this.root))
    if (node === undefined) return undefined
    const size = node.type === 'file'
      ? (node.content ?? Buffer.alloc(0)).length
      : node.type === 'symlink'
        ? (node.target ?? '').length
        : undefined
    return {
      version: node.version as never,
      type: node.type,
      ...(size !== undefined ? { size } : {}),
    }
  }

  async readText(target: FsTarget): Promise<string> {
    const node = this.nodes.get(this.follow(String(target.targetKey)))
    if (node === undefined) throw new FsError('not found', 'FS_NOT_FOUND')
    if (node.type !== 'file') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    return (node.content ?? Buffer.alloc(0)).toString('utf8')
  }

  async readBytes(target: FsTarget, _signal?: AbortSignal, maxBytes = Number.POSITIVE_INFINITY): Promise<Uint8Array> {
    const node = this.nodes.get(this.follow(String(target.targetKey)))
    if (node === undefined) throw new FsError('not found', 'FS_NOT_FOUND')
    if (node.type !== 'file') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    const content = node.content ?? Buffer.alloc(0)
    if (content.length > maxBytes) throw new FsError('too large', 'FS_TOO_LARGE')
    return new Uint8Array(content)
  }

  async listDir(target: FsTarget): Promise<FsDirEntry[]> {
    const directory = this.follow(String(target.targetKey))
    const node = this.nodes.get(directory)
    if (node === undefined) throw new FsError('not found', 'FS_NOT_FOUND')
    if (node.type !== 'directory') throw new FsError('not a directory', 'FS_NOT_DIRECTORY')
    const entries: FsDirEntry[] = []
    for (const [path, child] of this.nodes) {
      if (path === directory || posix.dirname(path) !== directory) continue
      entries.push({
        name: posix.basename(path),
        type: child.type === 'directory' ? 'directory' : child.type === 'file' ? 'file' : 'other',
        target: this.target(path),
        version: child.version as never,
        ...(child.type === 'file' ? { size: (child.content ?? Buffer.alloc(0)).length } : {}),
      })
    }
    return entries.sort((left, right) => left.name.localeCompare(right.name))
  }

  async writeText(target: FsTarget, content: string) {
    const path = String(target.targetKey)
    this.setFile(path, Buffer.from(content, 'utf8'))
    return {
      operation: 'update' as const,
      version: this.nodes.get(path)?.version as never,
      before: null,
      after: content,
    }
  }

  async writeBytes(target: FsTarget, data: Uint8Array) {
    const path = String(target.targetKey)
    this.setFile(path, Buffer.from(data))
    return { operation: 'update' as const, version: this.nodes.get(path)?.version as never }
  }

  async deleteFile(target: FsTarget) {
    const path = String(target.targetKey)
    const node = this.nodes.get(path)
    if (node === undefined) throw new FsError('not found', 'FS_NOT_FOUND')
    if (node.type !== 'file') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    this.nodes.delete(path)
    return { before: null }
  }

  async moveFile(source: FsTarget, destination: FsTarget) {
    const from = this.follow(String(source.targetKey))
    const fromNode = this.nodes.get(from)
    if (fromNode === undefined) throw new FsError('stale', 'FS_STALE_VERSION')
    if (fromNode.type !== 'file') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    const to = String(destination.targetKey)
    const toNode = this.nodes.get(to)
    if (toNode?.type === 'directory') throw new FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
    this.setFile(to, Buffer.from(fromNode.content ?? []))
    this.nodes.delete(from)
    return {
      sourceBefore: '',
      destination: {
        operation: 'update' as const,
        version: this.nodes.get(to)?.version as never,
        before: null,
        after: '',
      },
      sourceDeleted: true as const,
    }
  }
}

describe('fsPromises adapter', () => {
  let fake: FakeFs
  let fs: ReturnType<typeof createFsPromisesAdapter>

  beforeEach(() => {
    fake = new FakeFs()
    fs = createFsPromisesAdapter(fake as unknown as FileSystem, { cwd: '/workspace', platform: 'posix' })
  })

  it('maps remote FsError codes to Node errno codes', () => {
    const cases = [
      ['FS_NOT_FOUND', 'ENOENT'],
      ['FS_PERMISSION_DENIED', 'EACCES'],
      ['FS_SANDBOX_DENIED', 'EACCES'],
      ['FS_NOT_DIRECTORY', 'ENOTDIR'],
      ['FS_NOT_REGULAR_FILE', 'EISDIR'],
      ['FS_ALREADY_EXISTS', 'EEXIST'],
    ] as const
    for (const [remote, node] of cases) {
      const error = fsErrorToNodeErrno(new FsError(`boom ${remote}`, remote))
      expect(error.code).toBe(node)
      expect(error.cause).toBeInstanceOf(FsError)
    }
    const untouched = new Error('other')
    expect(fsErrorToNodeErrno(untouched)).toBe(untouched)
  })

  it('readFile returns a Buffer without encoding and a string for utf8', async () => {
    await fs.writeFile('/workspace/a.txt', 'hello')
    const buffer = await fs.readFile('/workspace/a.txt')
    expect(Buffer.isBuffer(buffer)).toBe(true)
    expect((buffer as Buffer).toString('utf8')).toBe('hello')
    await expect(fs.readFile('/workspace/a.txt', 'utf8')).resolves.toBe('hello')
    await expect(fs.readFile('/workspace/a.txt', { encoding: 'utf-8' })).resolves.toBe('hello')

    await fs.writeFile('/workspace/b.bin', Buffer.from([0, 1, 2, 255]))
    const binary = await fs.readFile('/workspace/b.bin')
    expect(Buffer.isBuffer(binary)).toBe(true)
    expect([...(binary as Buffer)]).toEqual([0, 1, 2, 255])
    await expect(fs.readFile('/workspace/missing', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('writeFile routes strings through writeText and bytes through writeBytes', async () => {
    await fs.writeFile('/workspace/dir/text.txt', 'text')
    await fs.writeFile('/workspace/dir/bytes.bin', new Uint8Array([9, 8, 7]))
    await expect(fs.readFile('/workspace/dir/text.txt', 'utf8')).resolves.toBe('text')
    expect([...(await fs.readFile('/workspace/dir/bytes.bin') as Buffer)]).toEqual([9, 8, 7])
    expect([...fake.nodes.keys()].some(path => path.includes('.dsh-mkdir-'))).toBe(false)
  })

  it('stat and lstat return Stats-like objects and ENOENT for absence', async () => {
    await fs.writeFile('/workspace/a.txt', 'hello')
    const stat = await fs.stat('/workspace/a.txt')
    expect(stat.isFile()).toBe(true)
    expect(stat.isDirectory()).toBe(false)
    expect(stat.isSymbolicLink()).toBe(false)
    expect(stat.size).toBe(5)
    expect(stat.mode & 0o170000).toBe(0o100000)
    expect(typeof stat.mtimeMs).toBe('number')
    expect(stat.mtime).toBeInstanceOf(Date)

    fake.addSymlink('/workspace/link.txt', '/workspace/a.txt')
    const followed = await fs.stat('/workspace/link.txt')
    expect(followed.isFile()).toBe(true)
    const link = await fs.lstat('/workspace/link.txt')
    expect(link.isSymbolicLink()).toBe(true)
    expect(link.isFile()).toBe(false)
    expect(link.mode & 0o170000).toBe(0o120000)

    await expect(fs.stat('/workspace/missing')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat('/workspace/missing')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('readdir supports string and Dirent-style results', async () => {
    await fs.writeFile('/workspace/dir/one.txt', '1')
    await fs.writeFile('/workspace/dir/two.txt', '2')
    await fs.mkdir('/workspace/dir/sub', { recursive: true })

    await expect(fs.readdir('/workspace/dir')).resolves.toEqual(['one.txt', 'sub', 'two.txt'])
    const entries = await fs.readdir('/workspace/dir', { withFileTypes: true }) as Array<{
      name: string
      isFile(): boolean
      isDirectory(): boolean
      isSymbolicLink(): boolean
    }>
    expect(entries.map(entry => entry.name)).toEqual(['one.txt', 'sub', 'two.txt'])
    expect(entries.find(entry => entry.name === 'one.txt')?.isFile()).toBe(true)
    expect(entries.find(entry => entry.name === 'sub')?.isDirectory()).toBe(true)
    expect(entries.find(entry => entry.name === 'one.txt')?.isSymbolicLink()).toBe(false)
    await expect(fs.readdir('/workspace/missing')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('mkdir creates directories through the workspace fs and enforces EEXIST/ENOENT', async () => {
    await fs.mkdir('/workspace/new/deep', { recursive: true })
    const created = await fs.stat('/workspace/new/deep')
    expect(created.isDirectory()).toBe(true)
    // The transient marker used to materialize the directory must be gone.
    await expect(fs.readdir('/workspace/new/deep')).resolves.toEqual([])

    await expect(fs.mkdir('/workspace/new/deep')).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(fs.mkdir('/workspace/new/deep', { recursive: true })).resolves.toBeUndefined()
    await expect(fs.mkdir('/workspace/missing/child')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.mkdir('/workspace/new/deep')).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('rm deletes files, honors force, and rejects EISDIR for directories without recursive', async () => {
    await fs.writeFile('/workspace/remove.txt', 'x')
    await fs.rm('/workspace/remove.txt')
    await expect(fs.stat('/workspace/remove.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.rm('/workspace/remove.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.rm('/workspace/remove.txt', { force: true })).resolves.toBeUndefined()

    await fs.writeFile('/workspace/tree/a.txt', 'a')
    await fs.writeFile('/workspace/tree/sub/b.txt', 'b')
    await expect(fs.rm('/workspace/tree')).rejects.toMatchObject({ code: 'EISDIR' })
    await fs.rm('/workspace/tree', { recursive: true })
    await expect(fs.stat('/workspace/tree/a.txt')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat('/workspace/tree/sub/b.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rename moves files via moveFile and overwrites the destination', async () => {
    await fs.writeFile('/workspace/old.txt', 'old')
    await fs.writeFile('/workspace/other.txt', 'other')
    await fs.rename('/workspace/old.txt', '/workspace/new.txt')
    await expect(fs.readFile('/workspace/new.txt', 'utf8')).resolves.toBe('old')
    await expect(fs.stat('/workspace/old.txt')).rejects.toMatchObject({ code: 'ENOENT' })

    await fs.rename('/workspace/new.txt', '/workspace/new.txt')
    await expect(fs.readFile('/workspace/new.txt', 'utf8')).resolves.toBe('old')

    await fs.rename('/workspace/other.txt', '/workspace/new.txt')
    await expect(fs.readFile('/workspace/new.txt', 'utf8')).resolves.toBe('other')
    await expect(fs.rename('/workspace/missing.txt', '/workspace/x.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('realpath returns the canonical process path and access checks existence', async () => {
    await fs.writeFile('/workspace/real.txt', 'x')
    await expect(fs.realpath('/workspace/./real.txt')).resolves.toBe('/workspace/real.txt')
    await expect(fs.realpath('real.txt')).resolves.toBe('/workspace/real.txt')
    await expect(fs.access('/workspace/real.txt')).resolves.toBeUndefined()
    await expect(fs.access('/workspace/nope')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
