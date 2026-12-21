/**
 * DSH 0.3.0 FileSystem write additions must route through the same world
 * decoding as read/write/edit. Remote targets never receive the local
 * per-call sandbox policy; local targets keep it.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { FsError } from '@deepseek-ai/dsh-fs'
import { SwitchFileSystem, type WorkspaceWorld } from '../../src/switch/switch-fs.ts'

const policy = { mode: 'workspace-write', workspaceRoot: '/' } as never
const hunk = [{ lineNumber: 1, oldLines: ['a'], newLines: ['b'], isEndOfFile: false }]

function world(backend: FileSystem, namespace: string): WorkspaceWorld {
  return { backend, namespace }
}

describe('SwitchFileSystem 0.3.0 write routing', () => {
  it('routes patchText/deleteFile/moveFile to the remote backend without the local sandbox policy', async () => {
    const remote = {
      resolve: vi.fn(async (path: string) => ({ targetKey: `/srv/${path}`, displayPath: `/srv/${path}` })),
      patchText: vi.fn(async () => ({ version: 'v1', before: 'a\n', after: 'b\n' })),
      deleteFile: vi.fn(async () => ({ before: 'a\n' })),
      moveFile: vi.fn(async () => ({
        sourceBefore: 'a\n',
        destination: { operation: 'update', version: 'v2', before: 'old\n', after: 'b\n' },
        sourceDeleted: true,
      })),
    } as unknown as FileSystem
    const local = {} as FileSystem
    const facade = new SwitchFileSystem(new Context(), {
      local,
      worldFor: (cwd) => cwd === '/remote-ws' ? world(remote, 'wfs://ws-1/') : world(local, ''),
      worldForNamespace: (namespace) => namespace === 'wfs://ws-1/' ? world(remote, namespace) : undefined,
    })

    const first = await facade.resolve('a.txt', { cwd: '/remote-ws' })
    const second = await facade.resolve('b.txt', { cwd: '/remote-ws' })
    expect(String(first.targetKey)).toBe('wfs://ws-1//srv/a.txt')

    await expect(facade.patchText(first, hunk, { version: 'v1' }, undefined, policy))
      .resolves.toEqual({ version: 'v1', before: 'a\n', after: 'b\n' })
    expect(remote.patchText).toHaveBeenCalledWith(
      { targetKey: '/srv/a.txt', displayPath: '/srv/a.txt' },
      hunk, { version: 'v1' }, undefined, undefined,
    )

    await expect(facade.deleteFile(first, { version: 'v1' }, undefined, policy)).resolves.toEqual({ before: 'a\n' })
    expect(remote.deleteFile).toHaveBeenCalledWith(
      { targetKey: '/srv/a.txt', displayPath: '/srv/a.txt' },
      { version: 'v1' }, undefined, undefined,
    )

    const moved = await facade.moveFile(first, second, { hunks: hunk }, undefined, policy)
    expect(moved.sourceDeleted).toBe(true)
    expect(remote.moveFile).toHaveBeenCalledWith(
      { targetKey: '/srv/a.txt', displayPath: '/srv/a.txt' },
      { targetKey: '/srv/b.txt', displayPath: '/srv/b.txt' },
      { hunks: hunk }, undefined, undefined,
    )
  })

  it('keeps the per-call sandbox policy for local-namespace targets', async () => {
    const local = {
      resolve: vi.fn(async (path: string) => ({ targetKey: path, displayPath: path })),
      patchText: vi.fn(async () => ({ version: 'v1', before: 'a\n', after: 'b\n' })),
      deleteFile: vi.fn(async () => ({ before: 'a\n' })),
    } as unknown as FileSystem
    const facade = new SwitchFileSystem(new Context(), {
      local,
      worldFor: () => world(local, ''),
      worldForNamespace: () => undefined,
    })
    const target = await facade.resolve('/local/a.txt')
    expect(String(target.targetKey)).toBe('/local/a.txt')

    await facade.patchText(target, hunk, undefined, undefined, policy)
    await facade.deleteFile(target, undefined, undefined, policy)

    expect(local.patchText).toHaveBeenCalledWith(
      { targetKey: '/local/a.txt', displayPath: '/local/a.txt' }, hunk, undefined, undefined, policy,
    )
    expect(local.deleteFile).toHaveBeenCalledWith(
      { targetKey: '/local/a.txt', displayPath: '/local/a.txt' }, undefined, undefined, policy,
    )
  })

  it('refuses to move a target across workspace worlds', async () => {
    const backendA = { resolve: async (path: string) => ({ targetKey: `/a/${path}`, displayPath: `/a/${path}` }) } as unknown as FileSystem
    const backendB = { resolve: async (path: string) => ({ targetKey: `/b/${path}`, displayPath: `/b/${path}` }) } as unknown as FileSystem
    const facade = new SwitchFileSystem(new Context(), {
      local: {} as FileSystem,
      worldFor: (cwd) => cwd === '/a' ? world(backendA, 'wfs://ws-a/') : world(backendB, 'wfs://ws-b/'),
      worldForNamespace: (namespace) => namespace === 'wfs://ws-a/'
        ? world(backendA, namespace)
        : namespace === 'wfs://ws-b/' ? world(backendB, namespace) : undefined,
    })
    const a = await facade.resolve('file.txt', { cwd: '/a' })
    const b = await facade.resolve('file.txt', { cwd: '/b' })

    await expect(facade.moveFile(a, b, {})).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(facade.moveFile(a, b, {})).rejects.toBeInstanceOf(FsError)
  })
})
