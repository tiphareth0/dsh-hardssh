/** M2.5: configurable remote environment initialization + caching. */
import { describe, expect, it, vi } from 'vitest'
import { invalidateRemoteEnvironment, readScrubbedRemoteEnvironment } from '../../src/remote/environment.ts'
import type { SshEngine } from '../../src/ssh/engine.ts'

function result(stdout: string, success = true) {
  return { success, exitCode: success ? 0 : 1, timedOut: false, stdout, stderr: '', durationMs: 1 }
}

function fakeEngine(entry: Record<string, unknown>, outputs: Array<ReturnType<typeof result>>) {
  const exec = vi.fn(async () => outputs.shift() ?? result(''))
  const engine = { findEntry: () => entry, exec } as unknown as SshEngine
  return { engine, exec }
}

describe('remote environment init modes', () => {
  it('runs an interactive-login shell with envInitScript and applies pathPrepend', async () => {
    const { engine, exec } = fakeEngine(
      { envInitMode: 'interactive-login', envInitScript: 'source ~/conda.sh', pathPrepend: ['/opt/conda/bin', '/usr/local/bin'] },
      [result('PATH=/usr/bin\0HOME=/home/alice\0DSH_SECRET=x\0')],
    )
    const env = await readScrubbedRemoteEnvironment(engine, 'h1')
    expect(env.get('PATH')).toBe('/opt/conda/bin:/usr/local/bin:/usr/bin')
    expect(env.get('HOME')).toBe('/home/alice')
    expect(env.has('DSH_SECRET')).toBe(false)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]![1]).toContain('-lic')
    expect(exec.mock.calls[0]![1]).toContain('source ~/conda.sh')
  })

  it('falls back from interactive-login to login when interactive init fails', async () => {
    const { engine, exec } = fakeEngine(
      { envInitMode: 'interactive-login' },
      [result('', false), result('PATH=/usr/bin\0HOME=/home/alice\0')],
    )
    const env = await readScrubbedRemoteEnvironment(engine, 'h2')
    expect(env.get('PATH')).toBe('/usr/bin')
    expect(exec).toHaveBeenCalledTimes(2)
    expect(exec.mock.calls[1]![1]).toContain('-lc')
  })

  it('skips shell initialization in none mode and caches until invalidated', async () => {
    const { engine, exec } = fakeEngine(
      { envInitMode: 'none' },
      [result('PATH=/usr/bin\0HOME=/home/alice\0'), result('PATH=/usr/bin\0HOME=/home/alice\0')],
    )
    await readScrubbedRemoteEnvironment(engine, 'h3')
    await readScrubbedRemoteEnvironment(engine, 'h3')
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]![1]).toContain('__DSH_HARDSSH_ENV_START__')
    expect(exec.mock.calls[0]![1]).toContain('env -0')
    invalidateRemoteEnvironment(engine, 'h3')
    await readScrubbedRemoteEnvironment(engine, 'h3')
    expect(exec).toHaveBeenCalledTimes(2)
  })
})
