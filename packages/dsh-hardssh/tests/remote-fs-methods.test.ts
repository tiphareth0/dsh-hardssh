/**
 * DSH 0.4.0 FileSystem contract on SshFileSystem + SwitchFileSystem:
 * writeBytes / patchText / deleteFile / moveFile / watch / processPathFromHostPath.
 *
 * Uses an in-memory fake SshEngine so the tests exercise the real provider code
 * (guards, line endings, hunk application, atomic publish path, locks).
 */
import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SshFileSystem } from '../src/remote/remote-fs.ts'
import { SwitchFileSystem, type WorkspaceWorld } from '../src/switch/switch-fs.ts'

interface FakeFile { data: Buffer; mode: number; mtime: number }

class FakeEngine {
  files = new Map<string, FakeFile>()
  dirs = new Set<string>(['/'])
  failRemove = false
  commands: string[] = []
  // Realistic millisecond epoch: entryVersion rounds mtime to seconds.
  clock = 1_700_000_000_000

  private entry(path: string) {
    const file = this.files.get(path)
    if (file !== undefined) return { type: 'file' as const, size: file.data.length, mtimeMs: file.mtime, mode: file.mode }
    if (this.dirs.has(path)) return { type: 'directory' as const, size: 0, mtimeMs: this.clock, mode: 0o755 }
    throw Object.assign(new Error(`No such file: ${path}`), { code: 'NO_SUCH_FILE' })
  }

  async canonicalRemotePath(_alias: string, path: string): Promise<string> { return posix.normalize(path) }
  async stat(_alias: string, path: string) { return this.entry(path) }
  async lstat(_alias: string, path: string) { return this.entry(path) }
  async readFile(_alias: string, path: string) {
    const f = this.files.get(path)
    if (f === undefined) throw Object.assign(new Error('No such file'), { code: 'NO_SUCH_FILE' })
    return { content: Buffer.from(f.data) }
  }
  async writeFile(_alias: string, path: string, data: Buffer) {
    this.clock += 10_000
    this.files.set(path, { data: Buffer.from(data), mode: 0o600, mtime: this.clock })
  }
  async mkdir(_alias: string, path: string) { this.dirs.add(path) }
  async rm(_alias: string, path: string, recursive = false) {
    if (this.failRemove && path === this.failingRemovePath) throw new Error('rm failed')
    if (recursive) {
      for (const key of [...this.files.keys()]) if (key.startsWith(path + '/')) this.files.delete(key)
      for (const d of [...this.dirs]) if (d.startsWith(path + '/')) this.dirs.delete(d)
      this.dirs.delete(path)
      return
    }
    if (!this.files.delete(path)) throw Object.assign(new Error('No such file'), { code: 'NO_SUCH_FILE' })
  }
  failingRemovePath = ''
  async rename(_alias: string, from: string, to: string) {
    const f = this.files.get(from)
    if (f === undefined) throw Object.assign(new Error('No such file'), { code: 'NO_SUCH_FILE' })
    this.files.delete(from)
    this.files.set(to, f)
  }
  async exec(_alias: string, command: string) {
    this.commands.push(command)
    const ok = (stdout = '') => ({ success: true, exitCode: 0, stdout, stderr: '', timedOut: false, durationMs: 1 })
    if (command.startsWith('chmod ')) return ok()
    // C5: exclusive placeholder creation via POSIX `set -C` noclobber.
    const placeholder = /set -C; : > '([^']+)'/.exec(command)
    if (placeholder !== null) {
      const target = placeholder[1]!
      if (this.files.has(target) || this.dirs.has(target)) return ok('exists')
      this.files.set(target, { data: Buffer.alloc(0), mode: 0o600, mtime: this.clock })
      return ok('created')
    }
    if (command.includes('ln -T --')) {
      const m = /ln -T -- '([^']+)' '([^']+)'/.exec(command)
      if (m !== null) {
        const [, tmp, target] = m
        if (this.files.has(target!) || this.dirs.has(target!)) return ok('exists')
        const f = this.files.get(tmp!)
        if (f === undefined) return ok('')
        this.files.delete(tmp!)
    this.clock += 10_000
        this.files.set(target!, { ...f, mtime: this.clock })
        return ok('created')
      }
      return ok()
    }
    if (command.startsWith('mv -f --')) {
      const m = /mv -f -- '([^']+)' '([^']+)'/.exec(command)
      if (m !== null) {
        const f = this.files.get(m[1]!)
        if (f !== undefined) { this.files.delete(m[1]!); this.files.set(m[2]!, f) }
      }
      return ok()
    }
    return ok()
  }
}

function setup() {
  const engine = new FakeEngine()
  const ctx = new Context()
  const fs = new SshFileSystem(ctx, engine as never, () => ({ mode: 'remote', alias: 'prod', remoteRoot: '/w' }), '/w')
  return { engine, fs, ctx }
}

async function writeFile(fs: SshFileSystem, path: string, text: string) {
  const target = await fs.resolve(path)
  const outcome = await fs.writeText(target, text)
  return { target, outcome }
}

describe('SshFileSystem 0.4.0 contract methods', () => {
  afterEach(() => { vi.useRealTimers() })

  it('writeBytes stores exact bytes without newline normalization', async () => {
    const { fs, engine } = setup()
    const target = await fs.resolve('/w/bin.dat')
    const result = await fs.writeBytes(target, new Uint8Array([0, 1, 2, 13, 10]))
    expect(result.operation).toBe('create')
    expect(engine.files.get('/w/bin.dat')!.data).toEqual(Buffer.from([0, 1, 2, 13, 10]))
  })

  it('createIfAbsent publishes content through a POSIX noclobber placeholder, not ln -T', async () => {
    const { fs, engine } = setup()
    const target = await fs.resolve('/w/only.txt')
    const created = await fs.writeText(target, 'fresh\n', { kind: 'createIfAbsent' })
    expect(created.operation).toBe('create')
    expect(engine.files.get('/w/only.txt')!.data.toString()).toBe('fresh\n')
    expect(engine.commands.some(command => command.includes('ln -T'))).toBe(false)
    expect(engine.commands.some(command => command.includes('set -C; : >'))).toBe(true)

    // An existing target is refused before it can be overwritten.
    const existingTarget = await fs.resolve('/w/only.txt')
    await expect(fs.writeText(existingTarget, 'clobber\n', { kind: 'createIfAbsent' }))
      .rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
    expect(engine.files.get('/w/only.txt')!.data.toString()).toBe('fresh\n')
  })

  it('does not chmod the staged file to 0000 when the server reports mode 0', async () => {
    const { fs, engine } = setup()
    engine.files.set('/w/zero.txt', { data: Buffer.from('old\n'), mode: 0, mtime: engine.clock })
    const target = await fs.resolve('/w/zero.txt')
    await fs.writeText(target, 'new\n')
    expect(engine.files.get('/w/zero.txt')!.data.toString()).toBe('new\n')
    expect(engine.commands.some(command => command.startsWith('chmod '))).toBe(false)
  })

  it('enforces remote read-only and workspace-write sandbox policies (M2.4)', async () => {
    const { fs, engine } = setup()
    const target = await fs.resolve('/w/guarded.txt')
    await expect(fs.writeText(target, 'nope', undefined, undefined, {
      mode: 'read-only', workspaceRoot: '/w',
    } as never)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(engine.files.has('/w/guarded.txt')).toBe(false)

    await expect(fs.writeText(target, 'nope', undefined, undefined, {
      mode: 'workspace-write', workspaceRoot: '/other',
    } as never)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(engine.files.has('/w/guarded.txt')).toBe(false)

    // Allowed write under the policy root succeeds.
    await fs.writeText(target, 'allowed', undefined, undefined, {
      mode: 'workspace-write', workspaceRoot: '/w',
    } as never)
    expect(engine.files.get('/w/guarded.txt')!.data.toString()).toBe('allowed')
  })

  it('patchText applies hunks, preserves CRLF, and reports FS_PATCH_MISMATCH / FS_STALE_VERSION', async () => {
    const { fs, engine } = setup()
    const { target, outcome } = await writeFile(fs, '/w/a.txt', 'line1\r\nline2\r\n')
    const result = await fs.patchText(target, [
      { lineNumber: 1, oldLines: ['line1'], newLines: ['LINE1'], isEndOfFile: false },
    ], { version: outcome.version })
    expect(result.after).toBe('LINE1\nline2\n')
    expect(engine.files.get('/w/a.txt')!.data.toString()).toBe('LINE1\r\nline2\r\n')

    await expect(fs.patchText(target, [
      { lineNumber: 1, oldLines: ['nope'], newLines: ['x'], isEndOfFile: false },
    ])).rejects.toMatchObject({ code: 'FS_PATCH_MISMATCH' })
    await expect(fs.patchText(target, [], { version: outcome.version })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  })

  it('deleteFile guards type/version and returns the LF basis', async () => {
    const { fs, engine } = setup()
    const { target, outcome } = await writeFile(fs, '/w/d.txt', 'hello\r\nworld\r\n')
    const deleted = await fs.deleteFile(target, { version: outcome.version })
    expect(deleted.before).toBe('hello\nworld\n')
    expect(engine.files.has('/w/d.txt')).toBe(false)
    await expect(fs.deleteFile(target)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    engine.dirs.add('/w/sub')
    const dirTarget = await fs.resolve('/w/sub')
    await expect(fs.deleteFile(dirTarget)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  })

  it('moveFile rejects same target, guards overwrite, moves, and reports source failure', async () => {
    const { fs, engine } = setup()
    const source = await fs.resolve('/w/s.txt')
    await fs.writeText(source, 'source\n')
    const same = await fs.resolve('/w/s.txt')
    await expect(fs.moveFile(source, same, {})).rejects.toMatchObject({ code: 'FS_SAME_TARGET' })

    const dest = await fs.resolve('/w/d.txt')
    await fs.writeText(dest, 'old\n')
    const dest2 = await fs.resolve('/w/d2.txt')
    await fs.writeText(dest2, 'old2\n')
    await expect(fs.moveFile(source, dest2, { expectedDestination: { kind: 'createIfAbsent' } }))
      .rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })

    const moved = await fs.moveFile(source, dest, {})
    expect(moved.sourceDeleted).toBe(true)
    expect(engine.files.get('/w/d.txt')!.data.toString()).toBe('source\n')
    expect(engine.files.has('/w/s.txt')).toBe(false)

    const source2 = await fs.resolve('/w/s2.txt')
    await fs.writeText(source2, 'x\n')
    const dest3 = await fs.resolve('/w/d3.txt')
    engine.failRemove = true
    engine.failingRemovePath = '/w/s2.txt'
    const partial = await fs.moveFile(source2, dest3, {})
    expect(partial.sourceDeleted).toBe(false)
    expect(engine.files.has('/w/d3.txt')).toBe(true)
  })

  it('watch polls stat signatures, notifies on change and stops after close', async () => {
    vi.useFakeTimers()
    const { fs, engine, } = setup()
    const { target } = await writeFile(fs, '/w/w.txt', 'one\n')
    const changed = vi.fn()
    const controller = new AbortController()
    const close = await fs.watch(target, changed, controller.signal)
    await vi.advanceTimersByTimeAsync(2000)
    expect(changed).not.toHaveBeenCalled()
    const f = engine.files.get('/w/w.txt')!
    f.data = Buffer.from('two\n'); f.mtime += 5_000
    await vi.advanceTimersByTimeAsync(5000)
    expect(changed).toHaveBeenCalledTimes(1)
    await close()
    const before = changed.mock.calls.length
    await vi.advanceTimersByTimeAsync(20000)
    expect(changed.mock.calls.length).toBe(before)
  })

  it('processPathFromHostPath is undefined for a remote world', () => {
    const { fs } = setup()
    expect(fs.processPathFromHostPath('C:\\Users\\a\\file.txt')).toBeUndefined()
  })
})

describe('SwitchFileSystem 0.4.0 routing', () => {
  it('refuses to move across worlds and routes the other methods to the owning backend', async () => {
    const calls: string[] = []
    const makeBackend = (name: string, ns: string): FileSystem => ({
      writeBytes: vi.fn(async () => { calls.push(`${name}:writeBytes`); return { operation: 'create', version: 'v' } }),
      patchText: vi.fn(async () => { calls.push(`${name}:patchText`); return { version: 'v', before: '', after: '' } }),
      deleteFile: vi.fn(async () => { calls.push(`${name}:deleteFile`); return { before: null } }),
      moveFile: vi.fn(async () => { calls.push(`${name}:move`); return { sourceBefore: null, destination: { operation: 'create', version: 'v', before: null, after: '' }, sourceDeleted: true } }),
      watch: vi.fn(async () => { calls.push(`${name}:watch`); return async () => {} }),
      processPathFromHostPath: vi.fn((p: string) => `${name}:${p}`),
    }) as unknown as FileSystem
    const local = makeBackend('local', '')
    const remote = makeBackend('remote', 'wfs://w1/')
    const remoteWorld: WorkspaceWorld = { backend: remote, namespace: 'wfs://w1/' }
    const localWorld: WorkspaceWorld = { backend: local, namespace: '' }
    const facade = new SwitchFileSystem(new Context(), {
      local,
      worldFor: () => localWorld,
      worldForNamespace: (ns) => (ns === 'wfs://w1/' ? remoteWorld : undefined),
      localRootExclusions: ['/anchors'],
      deniedRoots: ['/denied'],
    })
    const localTarget = { targetKey: 'l-key' as never, displayPath: '/l' }
    const remoteTarget = { targetKey: 'wfs://w1//remote-key' as never, displayPath: '/remote' }
    await facade.writeBytes(localTarget, new Uint8Array([1]))
    await facade.writeBytes(remoteTarget, new Uint8Array([2]))
    await facade.patchText(remoteTarget, [])
    await facade.deleteFile(localTarget)
    await facade.moveFile(remoteTarget, remoteTarget, {})
    await facade.watch(localTarget, () => {}, new AbortController().signal)
    expect(calls).toEqual([
      'local:writeBytes', 'remote:writeBytes', 'remote:patchText', 'local:deleteFile', 'remote:move', 'local:watch',
    ])
    await expect(facade.moveFile(localTarget, remoteTarget, {})).rejects.toMatchObject({ code: 'FS_IO_ERROR' })

    // processPathFromHostPath: denied / anchor paths never map; local delegates.
    expect(facade.processPathFromHostPath('/denied/x')).toBeUndefined()
    expect(facade.processPathFromHostPath('/anchors/ws/file')).toBeUndefined()
    expect(facade.processPathFromHostPath('/projects/app')).toBe('local:/projects/app')
  })
})
