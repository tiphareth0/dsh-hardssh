/** C9: cluster worker cap + probe timeout message in the connection manager. */
import { describe, expect, it } from 'vitest'
import { ConnectionManager } from '../../src/ssh/connection/manager.ts'
import type { ExecResult, SshHostEntry } from '../../src/ssh/protocol.ts'

function makeHosts(count: number): SshHostEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    alias: `h${index}`,
    host: `10.0.0.${index + 1}`,
    port: 22,
    user: 'u',
    auth: { kind: 'password', password: 'pw' },
    proxyJump: [],
    tags: [],
    createdAt: 0,
    updatedAt: 0,
  })) as unknown as SshHostEntry[]
}

function managerWith(hosts: SshHostEntry[], executor: (alias: string, command: string, options?: unknown) => Promise<ExecResult>, options: Record<string, unknown> = {}) {
  const byAlias = new Map(hosts.map(host => [host.alias, host]))
  const store = {
    path: ':memory:',
    list: () => hosts,
    find: (alias: string) => byAlias.get(alias),
    summarize: (entry: SshHostEntry) => entry,
  }
  return new ConnectionManager(store as never, options as never, undefined, { executor: executor as never })
}

const ok: ExecResult = { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }

describe('ConnectionManager C9 fixes', () => {
  it('honours a caller maxWorkers above 8 (up to 64) while the default stays 8', async () => {
    const run = async (count: number, maxWorkers?: number) => {
      let active = 0
      let peak = 0
      const manager = managerWith(makeHosts(count), async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, 10))
        active -= 1
        return ok
      })
      await manager.cluster({ command: 'true', ...(maxWorkers === undefined ? {} : { maxWorkers }) })
      return peak
    }
    expect(await run(12)).toBe(8)
    expect(await run(12, 12)).toBe(12)
    expect(await run(70, 100)).toBe(64)
  })

  it('reports the configured probeTimeoutMs in a probe timeout', async () => {
    const manager = managerWith(makeHosts(1), async () => ({
      ...ok,
      success: false,
      exitCode: null,
      timedOut: true,
      error: 'timed out',
    }), { probeTimeoutMs: 1234 })
    const result = await manager.test('h0')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('1234 ms')
  })
})
