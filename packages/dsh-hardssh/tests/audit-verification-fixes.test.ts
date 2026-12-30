/**
 * Regression suite locking in every P0/P1/P2 defect fixed after the
 * independent implementation verification audit.
 */
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import * as sdk from '../src/sdk/index.ts'
import { exposeRemoteHttpMcp } from '../src/sdk/index.ts'
import { StagingManager } from '../src/sdk/staging-manager.ts'
import { createFsPromisesAdapter } from '../src/sdk/fs-promises-adapter.ts'
import { WorkspaceRuntimeServiceImpl } from '../src/runtime/service.ts'
import { mountAmbientWorkspaceHooks } from '../src/runtime/ambient-hooks.ts'
import { currentAmbientWorkspaceId } from '../src/runtime/call-context.ts'
import { isPathUnderAnchor, translateAnchorPath } from '../src/shared/path-utils.ts'
import { readScrubbedRemoteEnvironment } from '../src/remote/environment.ts'
import { SshSubprocessRuntime } from '../src/remote/remote-subprocess.ts'
import { createExecHostTransport } from '../src/exec-host-bridge/transport.ts'
import { mountExecHostBridge } from '../src/exec-host-bridge/index.ts'
import { startMcpBridgeServer, type McpBridgeSession } from '../src/mcp-bridge/index.ts'
import { Vault } from '../src/ssh/vault.ts'
import { recoverGenericLedger } from '../src/runtime/workspace-migration.ts'
import { WebSocket } from 'ws'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('P0-1: SDK and WorkspaceRuntimeService security boundary', () => {
  it('does not export WorkspaceRuntimeServiceImpl or mountWorkspaceRuntime from sdk/index and exports exposeRemoteHttpMcp', () => {
    const exported = sdk as Record<string, unknown>
    expect(exported.WorkspaceRuntimeServiceImpl).toBeUndefined()
    expect(exported.mountWorkspaceRuntime).toBeUndefined()
    expect(typeof exported.exposeRemoteHttpMcp).toBe('function')
  })

  it('does not expose engine, core, internalEngine, or engineFor on WorkspaceRuntimeService or WorkspaceTarget', async () => {
    const uploaded: Array<{ remotePath: string }> = []
    const existingDirs = new Set<string>(['/srv/app'])
    const fakeFs = {
      resolve: vi.fn(async (input: string) => {
        if (input.includes('..') || input === '/etc/passwd') {
          throw new Error('path escapes workspace root')
        }
        const full = input.startsWith('/') ? input : `/srv/app/${input}`
        return { canonicalPath: full } as never
      }),
      processPath: vi.fn((t: { canonicalPath: string }) => t.canonicalPath),
      stat: vi.fn(async (t: { canonicalPath: string }) => (
        existingDirs.has(t.canonicalPath) ? { type: 'directory', size: 0 } : undefined
      )),
      lstat: vi.fn(),
      readText: vi.fn(),
      streamText: vi.fn(),
      readBytes: vi.fn(),
      readByteRange: vi.fn(),
      listDir: vi.fn(),
      writeText: vi.fn(),
      writeBytes: vi.fn(),
      editText: vi.fn(),
      patchText: vi.fn(),
      deleteFile: vi.fn(),
      moveFile: vi.fn(),
      watch: vi.fn(),
      processPathFromHostPath: vi.fn(),
      fileUrl: vi.fn(),
      contains: vi.fn(),
    }
    const fakeEngine = {
      connectedAliases: () => ['prod'],
      onConnectionState: () => () => {},
      upload: vi.fn(async (_alias: string, _local: string, remotePath: string) => {
        uploaded.push({ remotePath })
        return { bytes: 4, files: 1 }
      }),
      download: vi.fn(async () => ({ bytes: 4 })),
      mkdir: vi.fn(async (_alias: string, remotePath: string) => { existingDirs.add(remotePath) }),
      rm: vi.fn(async (_alias: string, remotePath: string) => { existingDirs.delete(remotePath) }),
      startTunnel: vi.fn(),
      stopTunnel: vi.fn(),
    }
    const record = {
      id: 'ws-sec',
      schemaVersion: 1 as const,
      title: 'Prod',
      provider: { id: 'ssh', connectionRef: { id: 'prod', alias: 'prod' } },
      location: { kind: 'posix' as const, root: '/srv/app' },
      anchor: { path: '/anchors/ws-sec', mode: 'managed' as const },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const fakeLedger = {
      list: async () => [record],
      get: async (id: string) => (id === 'ws-sec' ? record : undefined),
      findByAnchor: async (p: string) => (p.startsWith('/anchors/ws-sec') ? record : undefined),
      snapshotSync: () => ({ records: [record], revision: 1 }),
      subscribe: () => () => {},
    }

    const ctx = new Context()
    const service = new WorkspaceRuntimeServiceImpl(ctx, {
      ledger: fakeLedger as never,
      resolveSshWorld: () => ({ fs: fakeFs as never, subprocess: { spawn: vi.fn() } as never }),
      engine: fakeEngine as never,
    })
    const serviceAny = service as unknown as Record<string, unknown>
    expect(serviceAny.engine).toBeUndefined()
    expect(serviceAny.core).toBeUndefined()
    expect(serviceAny.internalEngine).toBeUndefined()
    expect(serviceAny.engineFor).toBeUndefined()

    const target = await service.resolveTarget({ workspaceId: 'ws-sec' })
    expect(target.kind).toBe('remote')
    const targetAny = target as unknown as Record<string, unknown>
    expect(targetAny.engine).toBeUndefined()
    expect(targetAny.core).toBeUndefined()

    // transfer.uploadFile / downloadFile must confine remotePath to workspace root
    await expect(target.transfer.uploadFile('/tmp/local.txt', '/etc/passwd')).rejects.toThrow(/escapes workspace root/)
    await expect(target.transfer.downloadFile('../../etc/passwd', '/tmp/out.txt')).rejects.toThrow(/escapes workspace root/)
    await target.transfer.uploadFile('/tmp/local.txt', 'data/ok.txt')
    expect(uploaded).toEqual([{ remotePath: '/srv/app/data/ok.txt' }])

    // fsPromises().rm({ recursive: true }) uses native root-confined mkdir/rm hooks
    const fsp = target.fsPromises()
    await fsp.mkdir('sub/dir', { recursive: true })
    expect(fakeEngine.mkdir).toHaveBeenCalledWith('prod', '/srv/app/sub/dir', undefined)
    await fsp.rm('sub/dir', { recursive: true })
    expect(fakeEngine.rm).toHaveBeenCalledWith('prod', '/srv/app/sub/dir', true, undefined)
    await expect(fsp.rm('/srv/app', { recursive: true })).rejects.toThrow(/workspace root/)

    await service.dispose()
    await ctx.fiber.dispose()
  })
})

describe('P0-2: ambient-hooks wraps tools/execute (not tools/pre-execute)', () => {
  it('registers on tools/execute and binds ALS during tool body execution', async () => {
    const registered: Array<{ event: string; fn: (...args: unknown[]) => unknown }> = []
    const fakeCtx = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        registered.push({ event, fn })
        return () => {}
      },
    }
    const dispose = mountAmbientWorkspaceHooks(fakeCtx as never, {
      findByAnchorSync: (p) => (p.startsWith('/anchors/ws1') ? { id: 'ws1' } : undefined),
    })

    expect(registered.map(r => r.event)).toContain('tools/execute')
    expect(registered.map(r => r.event)).not.toContain('tools/pre-execute')

    const toolsExecute = registered.find(r => r.event === 'tools/execute')!
    let observedDuringTool: string | undefined
    const result = await toolsExecute.fn(
      { agent: { session: { header: { cwd: '/anchors/ws1/sub' } } } },
      async () => {
        observedDuringTool = currentAmbientWorkspaceId()
        return 'ok'
      },
    )
    expect(result).toBe('ok')
    expect(observedDuringTool).toBe('ws1')
    expect(currentAmbientWorkspaceId()).toBeUndefined()
    dispose()
  })
})

describe('P0-3: exec-host-bridge awaited agent/created, transient probe error, and atomic upload', () => {
  it('returns an awaited promise from agent/created and does not poison host on transient SSH failure', async () => {
    let calls = 0
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const fakeCtx = {
      get(name: string) {
        if (name === 'execHosts') {
          return {
            handle: (id: string) => id,
            register: () => () => {},
          }
        }
        if (name === 'execHostPolicy') {
          return {
            allowedHosts: () => [{ kind: 'local' }],
            setAllowedHosts: vi.fn(async () => undefined),
            setCurrentHost: vi.fn(async () => {
              await new Promise(r => setTimeout(r, 15))
            }),
          }
        }
        return undefined
      },
      on(event: string, fn: (...args: unknown[]) => unknown) {
        listeners.set(event, fn)
        return () => { listeners.delete(event) }
      },
      inject(deps: unknown, cb: (c: unknown) => unknown) {
        return cb(fakeCtx)
      },
    }
    const transport = {
      probe: vi.fn(async () => {
        calls += 1
        if (calls === 1) {
          throw Object.assign(new Error('transient tcp reset'), {
            code: 'EXEC_HOST_SSH_PROBE_FAILED',
            nodeMissing: false,
          })
        }
        return { version: 'v24.22.3', nodePath: '/opt/node/bin/node', ok: true }
      }),
      open: vi.fn(),
    }
    const handle = mountExecHostBridge(fakeCtx as never, {
      daemon: { source: '/* daemon */', banner: { node: '>=24.0.0' } },
      hosts: { list: () => [{ alias: 'dev' }] },
      workspaces: {
        findByAnchorSync: (cwd: string) => (cwd.startsWith('/anchors/ws1')
          ? { id: 'ws1', alias: 'dev', anchorPath: '/anchors/ws1', remoteRoot: '/srv/app' }
          : undefined),
      },
      createTransport: () => transport as never,
    })
    await handle.ready

    const payload = {
      session: { header: { cwd: '/anchors/ws1/sub' } },
      agent: { id: 'a1' },
    }
    const hook = listeners.get('agent/created')
    expect(hook).toBeDefined()

    // First call hits transient error -> must NOT mark host as unsupported
    const p1 = hook!(payload)
    expect(p1).toBeInstanceOf(Promise)
    await p1
    expect(handle.status.nodeCapability.dev).toBe('unknown')

    // Second call re-probes and succeeds, translating subdir cwd
    const p2 = hook!(payload)
    expect(p2).toBeInstanceOf(Promise)
    await p2
    expect(handle.status.nodeCapability.dev).toBe('supported')
    expect(transport.probe).toHaveBeenCalledTimes(2)
    handle.dispose()
  })

  it('discovers node via remote login PATH, uploads daemon to temp sibling with 0600, and atomically renames', async () => {
    const uploads: string[] = []
    const renames: Array<{ from: string; to: string }> = []
    const execs: string[] = []
    const fakeSession = {
      stdin: new PassThrough(),
      close: () => {},
      onData: undefined as ((b: Buffer) => void) | undefined,
      onErrData: undefined as ((b: Buffer) => void) | undefined,
      onExit: undefined as ((c: number | null) => void) | undefined,
    }
    const engine = {
      find: () => ({ alias: 'dev' }),
      exec: vi.fn(async (_alias: string, cmd: string) => {
        execs.push(cmd)
        if (cmd.includes('env -0')) {
          return {
            success: true,
            exitCode: 0,
            stdout: '__DSH_HARDSSH_ENV_START__\0PATH=/custom/nvm:/usr/bin\0',
            stderr: '',
          }
        }
        if (cmd.includes('command -v node')) {
          return { success: true, exitCode: 0, stdout: '/custom/nvm/node\n', stderr: '' }
        }
        if (cmd.includes("'/custom/nvm/node' -v")) {
          return { success: true, exitCode: 0, stdout: 'v26.15.1\n', stderr: '' }
        }
        return { success: true, exitCode: 0, stdout: '', stderr: '' }
      }),
      upload: vi.fn(async (_alias: string, _local: string, remotePath: string) => {
        uploads.push(remotePath)
      }),
      rename: vi.fn(async (_alias: string, from: string, to: string) => {
        renames.push({ from, to })
      }),
      openExec: vi.fn(async (_alias: string, command: string) => {
        execs.push(`OPEN:${command}`)
        return fakeSession
      }),
    }
    const transport = createExecHostTransport({
      engine: engine as never,
      alias: 'dev',
      daemon: { source: 'export const ok = true;\n', banner: { node: '>=24.0.0' } },
      remoteHome: '/home/alice',
    })
    await transport.open({})
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatch(/\.tmp-/)
    expect(renames).toHaveLength(1)
    expect(renames[0]!.from).toBe(uploads[0])
    expect(renames[0]!.to).toMatch(/exec-host-daemon-.*\.mjs$/)
    expect(execs.some(c => c.includes('chmod 700') && c.includes('chmod 600'))).toBe(true)
    expect(execs.some(c => c.startsWith('OPEN:') && c.includes("'/custom/nvm/node'"))).toBe(true)
  })
})

describe('P1-6 & P1-7: Vault rekey/lock race and staged legacy migration', () => {
  it('Vault.lock() during an in-flight rekey() keeps the vault locked', async () => {
    const dir = makeTempDir('hardssh-vault-race-')
    const vault = new Vault(join(dir, 'vault.json'))
    await vault.unlock('password-one-1234')
    await vault.store('password', 'prod', 'secret-value')
    const rekeyPromise = vault.rekey('password-two-5678')
    vault.lock()
    await expect(rekeyPromise).rejects.toThrow(/locked/)
    expect(vault.status().locked).toBe(true)
  })

  it('recoverGenericLedger leaves no partial generic ledger when legacy recovery is rejected', async () => {
    const dir = makeTempDir('hardssh-mig-stage-')
    const genericPath = join(dir, 'index.v1.json')
    const legacyPath = join(dir, 'legacy.json')
    writeFileSync(legacyPath, JSON.stringify({
      version: 1,
      workspaces: [{
        id: 'ws-a',
        title: 'A',
        alias: 'prod',
        remoteRoot: '/srv/a',
        anchorPath: join(dir, 'anchors', 'ws-a'),
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }))
    // Requires two ids (ws-a and ws-b); legacy only has ws-a -> must be rejected
    const outcome = await recoverGenericLedger({
      genericPath,
      legacyPath,
      expectedIds: ['ws-a', 'ws-b'],
      log: () => {},
    })
    expect(outcome.recovered).toBe(false)
    expect(existsSync(genericPath)).toBe(false)
  })
})

describe('P1-8 & P1-9: fsPromises.realpath ENOENT and StagingManager relative paths + Windows names', () => {
  it('fsPromises.realpath throws ENOENT when target does not exist', async () => {
    const fs = {
      resolve: vi.fn(async (p: string) => ({ canonicalPath: p })),
      processPath: vi.fn((t: { canonicalPath: string }) => t.canonicalPath),
      stat: vi.fn(async () => {
        const err = new Error('not found') as Error & { code: string }
        err.code = 'FS_NOT_FOUND'
        throw err
      }),
    }
    const adapter = createFsPromisesAdapter(fs as never, { cwd: '/srv/app' })
    await expect(adapter.realpath('/srv/app/missing.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('StagingManager canonicalizes relative remote paths and sanitizes trailing dots/reserved names', async () => {
    const dir = makeTempDir('hardssh-stage-')
    const downloads: string[] = []
    const uploads: string[] = []
    const fakeTarget = {
      workspaceId: 'CON',
      kind: 'remote' as const,
      platform: 'linux' as const,
      root: '/srv/app',
      fs: {
        resolve: vi.fn(async (p: string) => ({ canonicalPath: p.startsWith('/') ? p : `/srv/app/${p}` })),
        processPath: vi.fn((t: { canonicalPath: string }) => t.canonicalPath),
        stat: vi.fn(async () => ({ type: 'file', size: 5 })),
      },
      transfer: {
        downloadFile: vi.fn(async (remotePath: string, localPath: string) => {
          downloads.push(remotePath)
          writeFileSync(localPath, 'hello')
        }),
        uploadFile: vi.fn(async (_localPath: string, remotePath: string) => {
          uploads.push(remotePath)
        }),
      },
    }
    const mgr = new StagingManager(fakeTarget as never, { stagingRoot: dir })
    const handle = await mgr.stageToLocalTemp('sub/file.txt. ')
    expect(handle.remotePath).toBe('/srv/app/sub/file.txt. ')
    expect(downloads).toEqual(['/srv/app/sub/file.txt. '])
    expect(handle.localPath).not.toMatch(/[. ]$/)
    expect(handle.localPath).not.toMatch(/[\\/]CON[\\/]/)
    await handle.syncBack()
    expect(uploads).toEqual(['/srv/app/sub/file.txt. '])
    await mgr.dispose()
  })
})

describe('P1-10, P1-11, P2-13b, P2-14: HTTP MCP helper, commandPolicy, stdin-end, typed errors, path-utils, MOTD sentinel', () => {
  it('exposeRemoteHttpMcp forwards port and builds endpointUrl', async () => {
    const dispose = vi.fn(async () => undefined)
    const target = {
      network: {
        forwardPort: vi.fn(async (remotePort: number) => ({
          localHost: '127.0.0.1',
          url: 'http://127.0.0.1:41234',
          localPort: 41234,
          remotePort,
          dispose,
        })),
      },
    }
    const exposed = await exposeRemoteHttpMcp(target as never, 8080, { path: '/mcp' })
    expect(exposed.url).toBe('http://127.0.0.1:41234')
    expect(exposed.endpointUrl).toBe('http://127.0.0.1:41234/mcp')
    expect(exposed.path).toBe('/mcp')
    expect(exposed.localPort).toBe(41234)
    await exposed.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('McpBridgeServer enforces commandPolicy and supports stdin-end half-close', async () => {
    const dir = makeTempDir('hardssh-mcp-policy-')
    let stdinEnded = false
    const session: McpBridgeSession = {
      stdin: new PassThrough(),
      close: vi.fn(),
    }
    session.stdin.on('end', () => { stdinEnded = true })
    session.stdin.resume()
    const engine = {
      find: (alias: string) => (alias === 'login' ? {
        commandPolicy: { denyCommands: ['python3'], hint: 'use srun' },
      } : undefined),
      openExec: vi.fn(async () => session),
    }
    const server = await startMcpBridgeServer({
      engine: engine as never,
      token: 'tok',
      port: 0,
      descriptorPath: join(dir, 'bridge.json'),
    })
    try {
      // Blocked by commandPolicy
      const ws1 = new WebSocket(server.url, { headers: { Authorization: 'Bearer tok' } })
      await new Promise<void>(r => ws1.once('open', () => r()))
      const errMsg = new Promise<Record<string, unknown>>((resolve) => {
        ws1.once('message', (d) => resolve(JSON.parse(String(d))))
      })
      ws1.send(JSON.stringify({ alias: 'login', argv: ['python3', 'train.py'] }))
      const blocked = await errMsg
      expect(blocked.type).toBe('error')
      expect(String(blocked.message)).toContain('use srun')
      expect(engine.openExec).not.toHaveBeenCalled()
      ws1.close()

      // Allowed command + stdin-end half-close
      const ws2 = new WebSocket(server.url, { headers: { Authorization: 'Bearer tok' } })
      await new Promise<void>(r => ws2.once('open', () => r()))
      const readyMsg = new Promise<void>((resolve) => {
        ws2.once('message', () => resolve())
      })
      ws2.send(JSON.stringify({ alias: 'login', argv: ['node', 'mcp.js'] }))
      await readyMsg
      ws2.send(JSON.stringify({ type: 'stdin-end' }))
      await vi.waitFor(() => expect(stdinEnded).toBe(true))
      expect(session.close).not.toHaveBeenCalled()
      ws2.close()
    } finally {
      await server.close()
    }
  })

  it('SshSubprocessRuntime throws SubprocessExecutableNotFoundError when missing', async () => {
    const ctx = new Context()
    const fakeEngine = {
      exec: vi.fn(async () => ({ success: false, exitCode: 1, timedOut: false, stdout: '', stderr: '', durationMs: 1 })),
    }
    const rt = new SshSubprocessRuntime(ctx, fakeEngine as never, () => ({
      mode: 'remote',
      alias: 'prod',
      remoteRoot: '/srv/app',
    }))
    await expect(rt.resolveExecutable('definitely-not-installed')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
    await ctx.fiber.dispose()
  })

  it('path-utils rejects .. escape in isPathUnderAnchor and normalizes translateAnchorPath', () => {
    expect(isPathUnderAnchor('/a/b', '/a/b/../c')).toBe(false)
    expect(translateAnchorPath('/a/b', '/srv/app', '/a/b/sub/../file.txt')).toBe('/srv/app/file.txt')
    // Out-of-anchor path is returned untouched (never rewritten into /srv/app/../c)
    expect(translateAnchorPath('/a/b', '/srv/app', '/a/b/../c')).toBe('/a/b/../c')
  })

  it('readScrubbedRemoteEnvironment ignores .bashrc MOTD before ENV_START_MARKER', async () => {
    const fakeEngine = {
      exec: vi.fn(async () => ({
        success: true,
        exitCode: 0,
        timedOut: false,
        stdout: 'Welcome to Ubuntu!\nFAKE=banner\n__DSH_HARDSSH_ENV_START__\0PATH=/opt/bin:/usr/bin\0HOME=/home/alice\0',
        stderr: '',
        durationMs: 1,
      })),
    }
    const env = await readScrubbedRemoteEnvironment(fakeEngine as never, 'motd-host')
    expect(env.get('PATH')).toBe('/opt/bin:/usr/bin')
    expect(env.get('HOME')).toBe('/home/alice')
    expect(env.has('FAKE')).toBe(false)
  })
})

describe('P0-4 & P2-14: SFTP ~/.ssh/config-only host upload & POST /api/dsh-ssh/refresh-env', () => {
  it('sftpRoutes accepts upload for a host only present in engine.find (~/.ssh/config) and opsRoutes serves refresh-env', async () => {
    const { createServer } = await import('node:http')
    const { sftpRoutes } = await import('../src/ssh/routes/sftp.ts')
    const { opsRoutes } = await import('../src/ssh/routes/ops.ts')
    const { SSH_API } = await import('../src/ssh/protocol.ts')
    const staging = makeTempDir('hardssh-route-stage-')
    const uploaded: string[] = []
    const renamed: Array<{ from: string; to: string }> = []
    const refreshed: string[] = []
    const routeCtx = {
      store: { find: () => undefined },
      engine: {
        find: (alias: string) => (alias === 'cfg-only' ? { alias: 'cfg-only', host: '10.0.0.1', port: 22, user: 'u', auth: 'key', keyReady: true, proxyJump: [], tags: [], createdAt: 0, updatedAt: 0 } : undefined),
        upload: async (_alias: string, _local: string, remotePath: string) => { uploaded.push(remotePath); return { bytes: 3, files: 1 } },
        rename: async (_alias: string, from: string, to: string) => { renamed.push({ from, to }) },
        rm: async () => undefined,
        refreshRemoteEnvironment: async (alias: string) => { refreshed.push(alias); return new Map([['PATH', '/usr/bin']]) },
      },
      staging,
      uploadLimitBytes: 1024 * 1024,
      guard: () => true,
      redact: (s: string) => s,
      safeErrorBody: (e: unknown) => ({ error: String(e) }),
    }
    const routes = [...sftpRoutes(routeCtx as never), ...opsRoutes(routeCtx as never)]
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const route = routes.find(r => r.kind === 'exact' && r.path === path)
      if (!route) { res.writeHead(404); res.end(); return }
      void route.handler(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`
    try {
      // 1) Upload to ~/.ssh/config-only host must succeed with 200 (not 404)
      const upRes = await fetch(`${base}${SSH_API.upload}?alias=cfg-only&remotePath=/tmp/hello.txt`, {
        method: 'POST',
        body: 'abc',
      })
      expect(upRes.status).toBe(200)
      const upText = await upRes.text()
      expect(upText).toContain('"ok":true')
      expect(uploaded).toHaveLength(1)
      expect(renamed[0]?.to).toBe('/tmp/hello.txt')

      // 2) POST /api/dsh-ssh/refresh-env refreshes the remote env cache
      const envRes = await fetch(`${base}${SSH_API.refreshEnv}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'cfg-only' }),
      })
      expect(envRes.status).toBe(200)
      await expect(envRes.json()).resolves.toEqual({ ok: true, alias: 'cfg-only', count: 1 })
      expect(refreshed).toEqual(['cfg-only'])
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('WorkspaceWorldPool namespace codec & legacy ssh:<id>: compatibility', () => {
  it('encodes wfs:// and decodes both wfs:// and legacy ssh:<id>: while rejecting malformed namespaces', async () => {
    const { encodeWorkspaceNamespace, decodeWorkspaceNamespace } = await import('../src/runtime/world-pool.ts')
    expect(encodeWorkspaceNamespace('ws1')).toBe('wfs://ws1/')
    expect(encodeWorkspaceNamespace('Ws Upper/1')).toBe('wfs://Ws%20Upper%2F1/')

    // Valid wfs:// and legacy ssh:<id>: forms
    expect(decodeWorkspaceNamespace('wfs://ws1/')).toBe('ws1')
    expect(decodeWorkspaceNamespace('wfs://WsUpper123//srv/app/a.ts')).toBe('WsUpper123')
    expect(decodeWorkspaceNamespace('wfs://ws%20space/')).toBe('ws space')
    expect(decodeWorkspaceNamespace('ssh:ws1:')).toBe('ws1')
    expect(decodeWorkspaceNamespace('ssh:ws1:/srv/app/a.ts')).toBe('ws1')
    expect(decodeWorkspaceNamespace('ssh:WsUpper123:')).toBe('WsUpper123')

    // Malformed / traversal / unknown schemes must fail closed
    for (const bad of [
      '',
      'wfs://',
      'wfs:///srv/app',
      'wfs://%E0%A4%A/',
      'wfs://a%2Fb/',
      'wfs://../',
      'wfs://./',
      'ssh:',
      'ssh::',
      'ssh::/etc/passwd',
      'ssh:ws1',
      'ssh:..:/etc/passwd',
      'ssh:.:/etc/passwd',
      'ssh:a/b:/etc/passwd',
      '/local/path',
    ]) {
      expect(decodeWorkspaceNamespace(bad), `expected undefined for ${JSON.stringify(bad)}`).toBeUndefined()
    }
  })

  it('routes legacy ssh:<id>: FsTargets through SwitchFileSystem, matches contains() with wfs://, and fails closed after removal', async () => {
    const { mkdirSync } = await import('node:fs')
    const { WorkspaceLedger } = await import('../src/runtime/workspace-ledger.ts')
    const { WorkspaceWorldPool } = await import('../src/runtime/world-pool.ts')
    const { SwitchFileSystem } = await import('../src/switch/switch-fs.ts')
    const { FakeEngine, asSshEngine } = await import('./providers/fake-ssh-engine.ts')

    const dir = makeTempDir('hardssh-legacy-ns-')
    const anchor = join(dir, 'anchor-ws1')
    mkdirSync(anchor, { recursive: true })
    const ledgerPath = join(dir, 'index.json')
    writeFileSync(ledgerPath, JSON.stringify([{
      schemaVersion: 1,
      id: 'WsLegacy1',
      title: 'legacy',
      provider: { id: 'ssh', connectionRef: { id: 'prod', alias: 'prod' } },
      location: { kind: 'posix', root: '/srv/app' },
      anchor: { path: anchor, mode: 'managed' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }]), 'utf8')

    const ctx = new Context()
    const fake = new FakeEngine()
    fake.seedFile('/srv/app/hello.txt', 'from-remote')
    const ledger = new WorkspaceLedger(ledgerPath, dir)
    const pool = new WorkspaceWorldPool(ctx, ledger, asSshEngine(fake))
    await pool.initialize()

    const localFs = {
      resolve: vi.fn(async (p: string) => ({ targetKey: p, displayPath: p })),
      readText: vi.fn(async () => 'MUST-NOT-READ-LOCAL'),
      stat: vi.fn(async () => ({ type: 'file', size: 1 })),
      contains: vi.fn(() => false),
    }
    const facade = new SwitchFileSystem(new Context(), {
      local: localFs as never,
      worldFor: (cwd) => pool.fsWorldFor(cwd, [dir]) ?? { backend: localFs as never, namespace: '' },
      worldForNamespace: (ns) => pool.fsWorldForNamespace(ns),
    })

    // Legacy ssh:<id>: targetKey resolves to the remote world (never local)
    const legacyTarget = { targetKey: 'ssh:WsLegacy1:/srv/app/hello.txt' as never, displayPath: '/srv/app/hello.txt' }
    await expect(facade.readText(legacyTarget)).resolves.toBe('from-remote')
    expect(localFs.readText).not.toHaveBeenCalled()

    // Modern wfs:// root target and legacy ssh:<id>: child target agree in contains()
    const rootTarget = await facade.resolve('.', { cwd: anchor })
    expect(String(rootTarget.targetKey)).toBe('wfs://WsLegacy1//srv/app')
    expect(facade.contains(rootTarget, legacyTarget)).toBe(true)

    // Case mismatch and empty-id ssh:: fail closed (never touch local)
    const wrongCase = { targetKey: 'ssh:wslegacy1:/srv/app/hello.txt' as never, displayPath: '/srv/app/hello.txt' }
    const emptyId = { targetKey: 'ssh::/etc/passwd' as never, displayPath: '/etc/passwd' }
    await expect(facade.readText(wrongCase)).rejects.toThrow(/cannot route/)
    await expect(facade.readText(emptyId)).rejects.toThrow(/cannot route/)
    expect(localFs.readText).not.toHaveBeenCalled()

    // Removing the workspace makes the legacy key fail closed immediately
    await ledger.remove('WsLegacy1')
    await expect(facade.readText(legacyTarget)).rejects.toThrow(/cannot route/)
    expect(localFs.readText).not.toHaveBeenCalled()

    await pool.dispose()
    await ctx.fiber.dispose()
  })
})
