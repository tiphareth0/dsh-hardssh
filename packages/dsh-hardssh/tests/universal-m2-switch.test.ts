/** M2.4: A-class 0-modification routing, ambient context and anchor translation. */
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { runWithWorkspace } from '../src/runtime/call-context.ts'
import { SwitchFileSystem, type WorkspaceWorld } from '../src/switch/switch-fs.ts'
import { SwitchSubprocessRuntime } from '../src/switch/switch-subprocess.ts'

const anchor = '/workspace/a'
const remoteRoot = '/remote/project'
const spec = (argv: readonly string[], cwd = anchor) => ({
  argv: [...argv],
  cwd,
  stdio: { stdin: 'ignore' as const, stdout: 'ignore' as const, stderr: 'ignore' as const },
  graceMs: 1000,
})

describe('M2.4 SwitchSubprocessRuntime A-class closure', () => {
  it('resolves git locally then executes the bare command remotely with translated anchor args/env', async () => {
    const localSpawn = vi.fn()
    const remoteSpawn = vi.fn((input) => ({ pid: -1, input }))
    const local = {
      spawn: localSpawn,
      resolveExecutable: vi.fn(async () => 'C:\\Program Files\\Git\\cmd\\git.exe'),
    } as unknown as SubprocessRuntime
    const remote = {
      spawn: remoteSpawn,
      resolveExecutable: vi.fn(async () => '/usr/bin/git'),
    } as unknown as SubprocessRuntime
    const switcher = new SwitchSubprocessRuntime(new Context(), {
      local,
      worldFor: (cwd) => (cwd !== undefined && cwd.startsWith(anchor) ? remote : undefined),
      remoteCwd: (cwd) => (cwd === undefined ? undefined : cwd.replace(anchor, remoteRoot)),
      remoteAnchor: (cwd) => (cwd !== undefined && cwd.startsWith(anchor) ? { anchorPath: anchor, remoteRoot } : undefined),
    })
    const git = await switcher.resolveExecutable('git')
    expect(git).toBe('C:\\Program Files\\Git\\cmd\\git.exe')
    switcher.spawn(spec([git, '-C', anchor, '--work-tree', `${anchor}/.git`, 'status'], anchor))
    expect(localSpawn).not.toHaveBeenCalled()
    const sent = (remoteSpawn.mock.calls[0]![0] as ReturnType<typeof spec> & { env?: Record<string, string> })
    expect(sent.argv).toEqual(['git', '-C', remoteRoot, '--work-tree', `${remoteRoot}/.git`, 'status'])
    expect(sent.cwd).toBe(remoteRoot)

    // env values pointing at the anchor are translated too
    switcher.spawn({ ...spec(['git', 'status']), env: { GIT_DIR: `${anchor}/.git`, KEEP: 'x' } })
    const withEnv = remoteSpawn.mock.calls[1]![0] as { env?: Record<string, string> }
    expect(withEnv.env).toEqual({ GIT_DIR: `${remoteRoot}/.git`, KEEP: 'x' })
  })

  it('never rewrites the script argument after bash -c', () => {
    const remoteSpawn = vi.fn()
    const local = { spawn: vi.fn() } as unknown as SubprocessRuntime
    const remote = { spawn: remoteSpawn } as unknown as SubprocessRuntime
    const switcher = new SwitchSubprocessRuntime(new Context(), {
      local,
      worldFor: (cwd) => (cwd !== undefined && cwd.startsWith(anchor) ? remote : undefined),
      remoteCwd: (cwd) => (cwd === undefined ? undefined : cwd.replace(anchor, remoteRoot)),
      remoteAnchor: () => ({ anchorPath: anchor, remoteRoot }),
    })
    switcher.spawn(spec(['bash', '-c', `cat ${anchor}/file.txt`], anchor))
    const sent = remoteSpawn.mock.calls[0]![0] as ReturnType<typeof spec>
    expect(sent.argv).toEqual(['bash', '-c', `cat ${anchor}/file.txt`])
  })

  it('falls back to the ambient remote resolver when a bare tool is absent locally', async () => {
    const local = {
      spawn: vi.fn(),
      resolveExecutable: vi.fn(async () => { throw new Error('ENOENT') }),
    } as unknown as SubprocessRuntime
    const remoteSpawn = vi.fn()
    const remote = {
      spawn: remoteSpawn,
      resolveExecutable: vi.fn(async () => '/opt/conda/bin/python3'),
    } as unknown as SubprocessRuntime
    const switcher = new SwitchSubprocessRuntime(new Context(), {
      local,
      worldFor: (cwd) => (cwd !== undefined && cwd.startsWith(anchor) ? remote : undefined),
      worldForWorkspace: (id) => (id === 'ws-remote' ? remote : undefined),
      remoteCwd: (cwd) => (cwd === undefined ? undefined : cwd.replace(anchor, remoteRoot)),
      remoteAnchor: () => ({ anchorPath: anchor, remoteRoot }),
    })
    const resolved = await runWithWorkspace('ws-remote', () => switcher.resolveExecutable('python3'))
    expect(resolved).toBe('/opt/conda/bin/python3')
    switcher.spawn(spec([resolved, '--version'], anchor))
    expect(remoteSpawn).toHaveBeenCalledTimes(1)
  })
})

describe('M2.4 SwitchFileSystem ambient workspace routing', () => {
  it('routes an unqualified POSIX path to the ambient workspace when cwd is omitted', async () => {
    const localResolve = vi.fn(async () => ({ targetKey: 'local', displayPath: '/local' }))
    const remoteResolve = vi.fn(async () => ({ targetKey: 'remote', displayPath: '/srv/project/a.ts' }))
    const local = { resolve: localResolve } as unknown as FileSystem
    const remote = { resolve: remoteResolve } as unknown as FileSystem
    const world: WorkspaceWorld = { backend: remote, namespace: 'wfs://ws-remote/', anchorPath: '/workspace/a', remoteRoot: '/srv/project' }
    const facade = new SwitchFileSystem(new Context(), {
      local,
      localRoots: ['/Users/me/.dsh'],
      worldFor: () => ({ backend: local, namespace: '' }),
      worldForNamespace: () => undefined,
      worldForWorkspace: (id) => (id === 'ws-remote' ? world : undefined),
    })
    const target = await runWithWorkspace('ws-remote', () => facade.resolve('/srv/project/a.ts'))
    expect(String(target.targetKey)).toBe('wfs://ws-remote/remote')
    expect(remoteResolve).toHaveBeenCalledTimes(1)
    expect(localResolve).not.toHaveBeenCalled()

    // Outside an ambient context the same path keeps the local default.
    await facade.resolve('/srv/project/a.ts')
    expect(localResolve).toHaveBeenCalledTimes(1)
  })
})
