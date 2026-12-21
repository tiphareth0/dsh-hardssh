/**
 * DSH 0.3.0 added abstract patchText/deleteFile/moveFile members to FileSystem.
 * These tests drive the real SshFileSystem over the in-memory fake engine: the
 * remote provider must keep the same guards and outcomes as the local backend.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { SshFileSystem } from '../../src/remote/remote-fs.ts'
import { FakeEngine, asSshEngine, canonicalPosix } from '../providers/fake-ssh-engine.ts'

const ROOT = '/srv/app'

function makeFs(fake = new FakeEngine()): SshFileSystem {
  const ctx = new Context()
  return new SshFileSystem(
    ctx,
    asSshEngine(fake),
    () => ({ mode: 'remote', alias: 'host', remoteRoot: ROOT }),
    ROOT,
  )
}

function replaceHunk(oldLine: string, newLine: string): PatchHunk {
  return { lineNumber: 1, oldLines: [oldLine], newLines: [newLine], isEndOfFile: false }
}

describe('SshFileSystem 0.3.0 write contract', () => {
  it('patchText applies hunks atomically and reports the LF-normalized edit outcome', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/notes.txt', 'alpha\nbeta\n')
    const fs = makeFs(fake)
    const target = await fs.resolve('notes.txt')
    const info = await fs.stat(target)

    const outcome = await fs.patchText(target, [replaceHunk('beta', 'BETA')], { version: info!.version })

    expect(outcome).toEqual({ version: expect.anything(), before: 'alpha\nbeta\n', after: 'alpha\nBETA\n' })
    expect(await fs.readText(await fs.resolve('notes.txt'))).toBe('alpha\nBETA\n')
    expect(fake.files.get('/srv/app/notes.txt')?.content).toBe('alpha\nBETA\n')
  })

  it('patchText preserves CRLF storage while matching on LF-normalized text', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/crlf.txt', 'one\r\ntwo\r\nthree\r\n')
    const fs = makeFs(fake)
    const target = await fs.resolve('crlf.txt')

    const outcome = await fs.patchText(target, [replaceHunk('two', 'TWO')])

    expect(outcome.before).toBe('one\ntwo\nthree\n')
    expect(outcome.after).toBe('one\nTWO\nthree\n')
    expect(fake.files.get('/srv/app/crlf.txt')?.content).toBe('one\r\nTWO\r\nthree\r\n')
  })

  it('patchText leaves the file untouched and reports FS_PATCH_MISMATCH when a hunk does not match', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/notes.txt', 'alpha\nbeta\n')
    const fs = makeFs(fake)
    const target = await fs.resolve('notes.txt')

    await expect(fs.patchText(target, [replaceHunk('missing', 'x')])).rejects.toMatchObject({ code: 'FS_PATCH_MISMATCH' })
    expect(fake.files.get('/srv/app/notes.txt')?.content).toBe('alpha\nbeta\n')
  })

  it('patchText and deleteFile reject a stale version without changing the file', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/notes.txt', 'alpha\n')
    const fs = makeFs(fake)
    const target = await fs.resolve('notes.txt')
    const stale = { version: FsVersion('stale-version') }

    await expect(fs.patchText(target, [replaceHunk('alpha', 'x')], stale)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(fs.deleteFile(target, stale)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(fake.files.has('/srv/app/notes.txt')).toBe(true)
  })

  it('deleteFile returns the removed text as its bounded basis and removes the remote file', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/gone.txt', 'remove me\n')
    const fs = makeFs(fake)
    const target = await fs.resolve('gone.txt')
    const info = await fs.stat(target)

    await expect(fs.deleteFile(target, { version: info!.version })).resolves.toEqual({ before: 'remove me\n' })
    expect(fake.files.has('/srv/app/gone.txt')).toBe(false)
    expect(await fake.stat('host', '/srv/app/gone.txt').catch(() => undefined)).toBeUndefined()
  })

  it('deleteFile rejects a directory with FS_NOT_REGULAR_FILE', async () => {
    const fake = new FakeEngine()
    fake.seedDir('/srv/app/sub')
    const fs = makeFs(fake)
    const target = await fs.resolve('sub')

    await expect(fs.deleteFile(target)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    expect(fake.files.get('/srv/app/sub')?.type).toBe('dir')
  })

  it('moveFile publishes the optionally patched destination, removes the source and reports both outcomes', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/src.txt', 'hello\nold\n')
    fake.seedDir('/srv/app/moved')
    const fs = makeFs(fake)
    const source = await fs.resolve('src.txt')
    const destination = await fs.resolve('moved/dst.txt')
    const sourceInfo = await fs.stat(source)

    const outcome = await fs.moveFile(source, destination, {
      hunks: [replaceHunk('old', 'new')],
      expectedSource: { version: sourceInfo!.version },
    })

    expect(outcome.sourceDeleted).toBe(true)
    expect(outcome.sourceBefore).toBe('hello\nold\n')
    expect(outcome.destination).toMatchObject({ operation: 'create', before: null, after: 'hello\nnew\n' })
    expect(fake.files.has('/srv/app/src.txt')).toBe(false)
    expect(fake.files.get('/srv/app/moved/dst.txt')?.content).toBe('hello\nnew\n')
  })

  it('moveFile rejects moving a file to itself and respects the destination create guard', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/a.txt', 'a\n')
    fake.seedFile('/srv/app/b.txt', 'b\n')
    const fs = makeFs(fake)
    const a = await fs.resolve('a.txt')
    const b = await fs.resolve('b.txt')

    await expect(fs.moveFile(a, a, {})).rejects.toMatchObject({ code: 'FS_SAME_TARGET' })
    await expect(fs.moveFile(a, b, { expectedDestination: { kind: 'createIfAbsent' } })).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
    expect(fake.files.get('/srv/app/a.txt')?.content).toBe('a\n')
    expect(fake.files.get('/srv/app/b.txt')?.content).toBe('b\n')
  })

  it('moveFile reports a retained source when deleting the source fails after destination publication', async () => {
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/src.txt', 'payload\n')
    fake.seedDir('/srv/app/out')
    const fs = makeFs(fake)
    const source = await fs.resolve('src.txt')
    const destination = await fs.resolve('out/dst.txt')
    const originalRm = fake.rm.bind(fake)
    const rm = vi.spyOn(fake, 'rm').mockImplementation(async (alias: string, remotePath: string, recursive = false) => {
      if (canonicalPosix(remotePath) === '/srv/app/src.txt') {
        const error = new Error('permission denied deleting source')
        ;(error as Error & { code?: string }).code = 'EACCES'
        throw error
      }
      return originalRm(alias, remotePath, recursive)
    })

    const outcome = await fs.moveFile(source, destination, {})

    expect(outcome.sourceDeleted).toBe(false)
    if (!outcome.sourceDeleted) {
      expect(outcome.sourceFailure.code).toBe('FS_PERMISSION_DENIED')
      expect(outcome.sourceFailure.message).toMatch(/permission denied/i)
    }
    expect(outcome.destination.after).toBe('payload\n')
    expect(fake.files.get('/srv/app/src.txt')?.content).toBe('payload\n')
    expect(fake.files.get('/srv/app/out/dst.txt')?.content).toBe('payload\n')
    rm.mockRestore()
  })
})
