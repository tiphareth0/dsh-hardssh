/**
 * Real M4 integration smoke: loads the installed official `@deepseek-ai/dsh-exec-host`
 * daemon, starts it through our SSH transport (with a local fake SSH engine),
 * registers the transport in the official `ExecHostRegistry`, and drives the
 * official `ExecHostFiles` file operations through the real daemon protocol.
 *
 * The official daemon banner requires Node `^24.22.3 || >=26.13.1`; this test
 * exercises the real daemon only when the running Node satisfies that banner
 * range (current dev machine: Node 26.x).
 */
import { Context } from '@deepseek-ai/cordis'
import ExecHostRegistry from '@deepseek-ai/dsh-exec-host'
import { ExecHostFiles } from '@deepseek-ai/dsh-fs-exec-host'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { loadExecHostDaemon } from '../../src/exec-host-bridge/daemon-loader.ts'
import { buildDaemonLaunchCommand, createExecHostTransport, type ExecHostExecSessionLike, type ExecHostSshEngine } from '../../src/exec-host-bridge/transport.ts'

describe('real official exec-host daemon integration', () => {
  it('loads the official daemon, runs ExecHostFiles over our transport, and rejects when Node is too old', async () => {
    const loaded = await loadExecHostDaemon()
    expect(loaded.available).toBe(true)
    if (!loaded.available) return
    expect(loaded.daemonPath).toContain('dsh-exec-host')
    expect(loaded.banner.node).toMatch(/\^24\.22\.3|>=26\.13\.1/)

    // 1) A simulated old Node (v24.19.0) must be refused cleanly by the real
    //    official banner range before any daemon is opened.
    const probeEngine: ExecHostSshEngine = {
      exec: async () => ({ success: true, exitCode: 0, stdout: 'v24.19.0', stderr: '' }),
      upload: async () => undefined,
      openExec: async () => { throw new Error('must not open a daemon when Node is unsupported') },
    }
    const strictTransport = createExecHostTransport({ engine: probeEngine, alias: 'host', daemon: loaded })
    await expect(strictTransport.open({
      signal: new AbortController().signal,
      killGraceMs: 1000,
      progress: { stage: () => undefined, log: () => undefined } as never,
    } as never)).rejects.toMatchObject({ code: 'EXEC_HOST_SSH_NODE_NOT_FOUND' })

    // 2) With the real Node 26.x runtime the strict banner range passes and the
    //    official daemon protocol runs end-to-end without any override.
    const dir = await mkdtemp(join(tmpdir(), 'hardssh-exec-host-real-'))
    const daemonFile = join(dir, 'exec-host-daemon.mjs')
    let childClosed = false
    let childExit: Promise<void> | undefined
    const session = (command: string): ExecHostExecSessionLike => {
      expect(command).toBe(buildDaemonLaunchCommand('node', '/tmp/exec-host-daemon.mjs', loaded.digest))
      expect(command).toContain('/tmp/exec-host-daemon.mjs')
      const child = spawn(process.execPath, [daemonFile, 'serve', '--stdio'], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      childExit = new Promise<void>((resolve) => { child.once('close', () => resolve()) })
      const pendingOut: Buffer[] = []
      const pendingErr: Buffer[] = []
      let pendingExit: { code: number | null } | undefined
      const s: Record<string, unknown> = {
        stdin: child.stdin,
        close: () => {
          if (!childClosed) {
            childClosed = true
            child.kill()
          }
        },
      }
      let outHandler: ((chunk: Buffer) => void) | undefined
      let errHandler: ((chunk: Buffer) => void) | undefined
      let exitHandler: ((code: number | null) => void) | undefined
      child.stdout.on('data', (chunk: Buffer) => {
        if (outHandler !== undefined) outHandler(chunk)
        else pendingOut.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (errHandler !== undefined) errHandler(chunk)
        else pendingErr.push(chunk)
      })
      child.on('close', (code: number | null) => {
        if (exitHandler !== undefined) exitHandler(code)
        else pendingExit = { code }
      })
      Object.defineProperty(s, 'onData', {
        set(fn: (chunk: Buffer) => void) {
          outHandler = fn
          for (const chunk of pendingOut.splice(0)) fn(chunk)
        },
        get: () => outHandler,
      })
      Object.defineProperty(s, 'onErrData', {
        set(fn: (chunk: Buffer) => void) {
          errHandler = fn
          for (const chunk of pendingErr.splice(0)) fn(chunk)
        },
        get: () => errHandler,
      })
      Object.defineProperty(s, 'onExit', {
        set(fn: (code: number | null) => void) {
          exitHandler = fn
          if (pendingExit !== undefined) fn(pendingExit.code)
        },
        get: () => exitHandler,
      })
      return s as unknown as ExecHostExecSessionLike
    }
    const engine: ExecHostSshEngine = {
      exec: async () => ({ success: true, exitCode: 0, stdout: process.version, stderr: '' }),
      upload: async () => undefined,
      openExec: async (_alias, command) => session(command),
    }
    const transport = createExecHostTransport({
      engine,
      alias: 'host',
      daemon: loaded,
      remoteHome: '/tmp',
      remoteDaemonPath: '/tmp/exec-host-daemon.mjs',
      uploadDaemon: async (_alias, remotePath, localPath) => {
        expect(remotePath).toBe('/tmp/exec-host-daemon.mjs')
        await copyFile(localPath, daemonFile)
      },
    })
    const ctx = new Context()
    const registry = new ExecHostRegistry(ctx, ExecHostRegistry.Config({}))
    const handle = registry.handle('hardssh-real-test')
    const unregister = registry.register({ handle, displayName: 'real-test' }, transport)
    const ops = new ExecHostFiles(registry).files(handle)
    try {
      const file = join(dir, 'proof.txt')
      const target = await ops.resolve(file, { cwd: dir })
      const written = await ops.writeText(target, 'hello real daemon\n')
      expect(written.operation).toBe('create')
      expect(await ops.readText(target)).toBe('hello real daemon\n')
      expect(await ops.stat(target)).toMatchObject({ type: 'file', size: 18 })
      await writeFile(join(dir, 'other.txt'), 'x')
      const dirTarget = await ops.resolve(dir, { cwd: dir })
      const listed = await ops.listDir(dirTarget)
      expect(listed.map(entry => entry.name)).toContain('proof.txt')
    } finally {
      unregister()
      await (registry as unknown as { dispose(): Promise<void> }).dispose()
      // Wait for the child process (whose cwd is `dir`) to actually exit before
      // removing the temp directory; Windows reports EBUSY otherwise.
      if (childExit !== undefined) {
        await Promise.race([childExit, new Promise<void>((resolve) => setTimeout(resolve, 3000))])
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 60_000)
})
