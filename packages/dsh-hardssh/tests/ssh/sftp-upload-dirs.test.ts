/**
 * C2 regressions: recursive SFTP upload creates every missing remote parent
 * directory, and remote path handling uses POSIX semantics even on Windows.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Client, SFTPWrapper } from 'ssh2'
import { SftpService, type SftpClientAccess, type SftpOptions } from '../../src/ssh/sftp/service.ts'

const OPTS: SftpOptions = {
  sftpConcurrency: 1,
  sftpOpenTimeoutMs: 1000,
  sftpOperationTimeoutMs: 5000,
  sftpReadTimeoutMs: 5000,
  maxReadFileBytes: 1_000_000,
  sftpTransferIdleTimeoutMs: 1000,
  sftpRecursiveRmTimeoutMs: 5000,
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeService() {
  const dirs = new Set<string>(['/'])
  const mkdir = vi.fn((path: string, cb: (error?: Error) => void) => {
    dirs.add(path)
    cb(undefined)
  })
  const fastPut = vi.fn((_src: string, _dst: string, _options: unknown, cb: (error?: Error) => void) => cb(undefined))
  const stat = vi.fn((path: string, cb: (error: Error | undefined, stats?: unknown) => void) => {
    if (dirs.has(path)) {
      cb(undefined, { isDirectory: () => true, isFile: () => false })
      return
    }
    const missing = Object.assign(new Error(`no such file: ${path}`), { code: 2 })
    cb(missing)
  })
  const sftp = {
    once: () => {},
    end: () => {},
    stat,
    mkdir,
    fastPut,
  } as unknown as SFTPWrapper
  const client = {
    sftp: (cb: (error: Error | undefined, sftp?: SFTPWrapper) => void) => cb(undefined, sftp),
  } as unknown as Client
  const access: SftpClientAccess = {
    withClient: async (_alias, fn) => fn(client, { markCommitted: () => {} }),
    acquire: async () => { throw new Error('not used in this test') },
  }
  const service = new SftpService(access, OPTS)
  return { service, mkdir, fastPut, dirs }
}

describe('SftpService.upload remote directories', () => {
  it('creates each missing parent of every nested file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sftp-upload-'))
    tempDirs.push(base)
    const local = join(base, 'tree')
    mkdirSync(join(local, 'sub', 'deep'), { recursive: true })
    writeFileSync(join(local, 'root.txt'), 'root')
    writeFileSync(join(local, 'sub', 'mid.txt'), 'mid')
    writeFileSync(join(local, 'sub', 'deep', 'leaf.txt'), 'leaf')

    const { service, mkdir, fastPut } = makeService()
    const result = await service.upload('host', local, '/srv/target', true)
    expect(result.files).toBe(3)
    const created = new Set(mkdir.mock.calls.map(call => call[0]))
    for (const path of ['/srv', '/srv/target', '/srv/target/sub', '/srv/target/sub/deep']) {
      expect(created.has(path)).toBe(true)
    }
    expect(new Set(fastPut.mock.calls.map(call => call[1]))).toEqual(new Set([
      '/srv/target/root.txt',
      '/srv/target/sub/mid.txt',
      '/srv/target/sub/deep/leaf.txt',
    ]))
  })

  it('uses POSIX dirname for a remote file name containing a backslash on Windows', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sftp-upload-'))
    tempDirs.push(base)
    const local = join(base, 'one.txt')
    writeFileSync(local, 'one')

    const { service, mkdir, fastPut } = makeService()
    // POSIX: the parent of `/srv/target/dir\\name.txt` is `/srv/target`.
    // Win32 `dirname()` would wrongly treat the backslash as a separator and
    // create `/srv/target/dir` instead.
    await service.upload('host', local, '/srv/target/dir\\name.txt', false)
    const created = new Set(mkdir.mock.calls.map(call => call[0]))
    expect(created.has('/srv/target')).toBe(true)
    expect(created.has('/srv/target/dir')).toBe(false)
    expect(fastPut.mock.calls[0]![1]).toBe('/srv/target/dir\\name.txt')
  })
})
