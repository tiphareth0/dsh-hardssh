import { describe, expect, it } from 'vitest'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessRuntime,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import {
  createChildProcessAdapter,
  type ChildProcessLike,
} from '../../src/sdk/child-process-adapter.ts'

interface FakeProcess {
  spec: SubprocessSpawnSpec
  handle: SubprocessHandle
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  terminated: boolean
  finish(code?: number | null, signal?: NodeJS.Signals | null): void
}

function createFakeRuntime() {
  const spawned: FakeProcess[] = []
  let throwError: Error | undefined
  const runtime = {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      if (throwError !== undefined) {
        const error = throwError
        throwError = undefined
        throw error
      }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new PassThrough()
      let resolveDone!: (outcome: SubprocessOutcome) => void
      let resolved = false
      const done = new Promise<SubprocessOutcome>((resolve) => { resolveDone = resolve })
      let proc!: FakeProcess
      const handle: SubprocessHandle = {
        stdin,
        stdout,
        stderr,
        control: undefined,
        collected: {},
        done,
        terminate() {
          proc.terminated = true
        },
        waitForExit() {
          return done.then(() => true)
        },
      }
      proc = {
        spec,
        handle,
        stdout,
        stderr,
        stdin,
        terminated: false,
        finish(code = 0, signal = null) {
          if (resolved) return
          resolved = true
          resolveDone({ exitCode: code, signal })
          stdout.end()
          stderr.end()
          stdin.end()
        },
      }
      spawned.push(proc)
      return handle
    },
  } as unknown as SubprocessRuntime
  return {
    runtime,
    spawned,
    failNext(error: Error) { throwError = error },
  }
}

function makeAdapter(runtime: SubprocessRuntime) {
  return createChildProcessAdapter({ subprocess: runtime, root: '/workspace', platform: 'posix' })
}

describe('childProcess adapter', () => {
  it('spawn maps to target.subprocess.spawn and emits stdout, exit, and close', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const child = adapter.spawn('git', ['status', '--short'], {
      cwd: '/srv/repo',
      env: { GIT_PAGER: 'cat' },
    }) as ChildProcessLike

    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.spec).toMatchObject({
      argv: ['git', 'status', '--short'],
      cwd: '/srv/repo',
      env: { GIT_PAGER: 'cat' },
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 3000,
    })

    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const exits: Array<[number | null, NodeJS.Signals | null]> = []
    const closes: Array<[number | null, NodeJS.Signals | null]> = []
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)))
    child.on('exit', (code, signal) => exits.push([code, signal]))
    child.on('close', (code, signal) => closes.push([code, signal]))
    const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()) })

    spawned[0]!.stdout.write(' M file\n')
    spawned[0]!.stderr.write('warning\n')
    spawned[0]!.finish(0)

    await closed
    expect(Buffer.concat(stdout).toString('utf8')).toBe(' M file\n')
    expect(Buffer.concat(stderr).toString('utf8')).toBe('warning\n')
    expect(exits).toEqual([[0, null]])
    expect(closes).toEqual([[0, null]])
    expect(child.exitCode).toBe(0)
    expect(child.signalCode).toBeNull()
  })

  it('kill/terminate delegate to the subprocess handle and allow SIGKILL escalation after SIGTERM', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const child = adapter.spawn('sleep', ['10']) as ChildProcessLike

    expect(child.kill('SIGTERM')).toBe(true)
    expect(spawned[0]!.terminated).toBe(true)
    expect(child.killed).toBe(true)
    // Repeated SIGTERM is a no-op, while SIGKILL escalation is permitted once.
    expect(child.kill('SIGTERM')).toBe(false)
    expect(child.kill('SIGKILL')).toBe(true)
    expect(child.kill('SIGKILL')).toBe(false)

    const closed = once(child, 'close')
    spawned[0]!.finish(null, 'SIGKILL')
    await closed
    expect(child.signalCode).toBe('SIGKILL')
    expect(child.exitCode).toBeNull()
  })

  it('reports synchronous spawn failures asynchronously as error + close', async () => {
    const { runtime, failNext } = createFakeRuntime()
    failNext(new Error('spawn exploded'))
    const adapter = makeAdapter(runtime)
    const child = adapter.spawn('missing-tool') as ChildProcessLike

    const errorEvent = once(child, 'error')
    // `events.once(child, 'close')` would reject when 'error' fires first; the
    // adapter is expected to emit both, so listen for close directly.
    const closeEvent = new Promise<void>((resolve) => { child.once('close', () => resolve()) })
    const [error] = await errorEvent
    expect((error as Error).message).toBe('spawn exploded')
    await closeEvent
    expect(child.exitCode).toBeNull()
  })

  it('execFile collects stdout/stderr and resolves on exit code 0', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const promise = adapter.execFile('git', ['rev-parse', 'HEAD'], { cwd: '/srv/repo' })
    expect(spawned[0]!.spec).toMatchObject({
      argv: ['git', 'rev-parse', 'HEAD'],
      cwd: '/srv/repo',
    })

    spawned[0]!.stdout.write('abc123\n')
    spawned[0]!.stderr.write('note\n')
    spawned[0]!.finish(0)

    await expect(promise).resolves.toEqual({ stdout: 'abc123\n', stderr: 'note\n' })
    expect((promise as { stdout?: unknown }).stdout).toBeDefined()
    expect(typeof (promise as { on?: unknown }).on).toBe('function')
  })

  it('execFile rejects with exit code and captured output on non-zero exit', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const promise = adapter.execFile('false', [])
    spawned[0]!.stdout.write('partial')
    spawned[0]!.stderr.write('bad things')
    spawned[0]!.finish(2)

    await expect(promise).rejects.toMatchObject({
      code: 2,
      stdout: 'partial',
      stderr: 'bad things',
    })
  })

  it('execFile supports Buffer encoding', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const promise = adapter.execFile('cat', [], { encoding: 'buffer' })
    spawned[0]!.stdout.write('hi')
    spawned[0]!.finish(0)
    const result = await promise
    expect(Buffer.isBuffer(result.stdout)).toBe(true)
    expect((result.stdout as Buffer).toString('utf8')).toBe('hi')
  })

  it('execFile rejects on timeout and terminates the child', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const promise = adapter.execFile('sleep', ['5'], { timeout: 20 })
    await expect(promise).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    expect(spawned[0]!.terminated).toBe(true)
    spawned[0]!.finish(0)
  })

  it('execFile rejects when maxBuffer is exceeded and terminates the child', async () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    const promise = adapter.execFile('echo', [], { maxBuffer: 4 })
    spawned[0]!.stdout.write('12345')
    await expect(promise).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
    expect(spawned[0]!.terminated).toBe(true)
    spawned[0]!.finish(0)
  })

  it('shell mode on posix targets invokes /bin/sh -c', () => {
    const { runtime, spawned } = createFakeRuntime()
    const adapter = makeAdapter(runtime)
    adapter.spawn('echo hi && ls', [], { shell: true })
    expect(spawned[0]!.spec.argv).toEqual(['/bin/sh', '-c', 'echo hi && ls'])
  })
})
