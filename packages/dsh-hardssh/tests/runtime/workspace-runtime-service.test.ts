/** M2/M3: WorkspaceRuntimeService resolves local/remote targets and exposes the public contract. */
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceCore } from '../../src/runtime/workspace-core.ts'
import { WorkspaceRuntimeServiceImpl } from '../../src/runtime/service.ts'
import type { WorkspaceRecord } from '../../src/runtime/workspace-model.ts'

const anchor = '/workspace/ws-upper'
const record: WorkspaceRecord = {
  schemaVersion: 1,
  id: 'WsUpper123',
  title: 'demo',
  provider: { id: 'ssh', connectionRef: { id: 'demo-host', alias: 'demo-host' } },
  location: { kind: 'posix', root: '/srv/projects/demo-app' },
  anchor: { path: anchor, mode: 'managed' },
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
}

function setup() {
  const fs = { resolve: vi.fn(), readBytes: vi.fn(), writeBytes: vi.fn() } as unknown as FileSystem
  const subprocess = { spawn: vi.fn(), resolveExecutable: vi.fn() } as unknown as SubprocessRuntime
  const connection = {
    workspaceId: record.id,
    providerId: 'ssh',
    get: (capability: string) => capability === 'workspace.fs' ? fs : capability === 'workspace.process' ? subprocess : undefined,
    status: () => 'ready',
    close: async () => {},
  }
  const core = {
    ledger: { snapshotSync: () => ({ records: [record] }) },
    get: async (id: string) => (id === record.id ? record : undefined),
    findByAnchor: async (path: string) => (path === anchor || path.startsWith(`${anchor}/`) ? record : undefined),
    openById: async () => connection,
  } as unknown as WorkspaceCore
  let stateListener: ((alias: string, state: string) => void) | undefined
  const engine = {
    onConnectionState: vi.fn((listener: (alias: string, state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected') => void) => {
      stateListener = listener
      return () => { stateListener = undefined }
    }),
  }
  const ctx = new Context()
  const service = new WorkspaceRuntimeServiceImpl(ctx, {
    core,
    engine: engine as never,
    localFs: {} as FileSystem,
    localSubprocess: {} as SubprocessRuntime,
  })
  return { service, engine, emitState: (state: 'connected' | 'reconnecting' | 'degraded' | 'disconnected') => stateListener?.('demo-host', state) }
}

describe('WorkspaceRuntimeService', () => {
  it('resolves an SSH anchor into one uniform remote WorkspaceTarget with path translation', async () => {
    const { service } = setup()
    const target = await service.resolveTarget({ cwd: `${anchor}/src` })
    expect(target).toMatchObject({
      kind: 'remote',
      backendKind: 'ssh',
      workspaceId: 'WsUpper123',
      platform: 'posix',
      root: '/srv/projects/demo-app',
      anchorPath: anchor,
    })
    expect(target.toTargetPath(`${anchor}/src/a.ts`)).toBe('/srv/projects/demo-app/src/a.ts')
    expect(target.toAnchorPath('/srv/projects/demo-app/src/a.ts')).toBe(`${anchor}/src/a.ts`)
    expect(target.getState()).toBe('connected')

    expect(service.matchAnchor(`${anchor}/src/a.ts`)?.id).toBe('WsUpper123')
    expect(service.listWorkspaces().map(entry => entry.id)).toEqual(['WsUpper123'])
  })

  it('runs callbacks inside ambient workspace context and exposes connection state subscriptions', async () => {
    const { service, emitState } = setup()
    const target = await service.resolveTarget({ workspaceId: 'WsUpper123' })
    expect(service.runWithWorkspace('ws-ambient', () => 'ok')).toBe('ok')
    const states: string[] = []
    const unsubscribe = target.onStateChange(state => states.push(state))
    emitState('reconnecting')
    emitState('connected')
    expect(states).toEqual(['reconnecting', 'connected'])
    expect(target.getState()).toBe('connected')
    unsubscribe()
  })

  it('returns a local target for unmatched paths and keeps backend disposers idempotent', async () => {
    const { service } = setup()
    const local = await service.resolveTarget({ cwd: '/local/project' })
    expect(local).toMatchObject({ kind: 'local', backendKind: 'local', workspaceId: 'local' })
    const backend = {
      kind: 'docker',
      validateConfig: async () => {},
      open: async () => { throw new Error('not opened') },
      close: async () => {},
      dispose: vi.fn(async () => {}),
    }
    const dispose = service.registerBackend(backend)
    expect(service.registeredBackends().map(item => item.kind)).toEqual(['docker'])
    dispose()
    dispose()
    expect(service.registeredBackends()).toEqual([])
  })
})
