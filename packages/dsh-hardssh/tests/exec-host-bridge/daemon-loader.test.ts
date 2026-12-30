import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  loadExecHostDaemon,
  parseDaemonBanner,
  parseNodeVersion,
  satisfiesNodeRange,
  tryParseDaemonBanner,
} from '../../src/exec-host-bridge/daemon-loader.ts'

const dirs: string[] = []
const BANNER = '// dsh-exec-host-daemon {"version":"0.4.0-rc.2","protocol":{"major":1,"minor":0},"capabilities":[],"node":"^24.22.3 || >=26.13.1"}'
const SOURCE = `${BANNER}\nexport const daemon = true\n`

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDaemon(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'hardssh-daemon-test-'))
  dirs.push(dir)
  const file = join(dir, 'daemon.js')
  writeFileSync(file, source)
  return file
}

describe('daemon banner parsing', () => {
  it('parses the official first-line metadata banner', () => {
    const banner = parseDaemonBanner(SOURCE)
    expect(banner.node).toBe('^24.22.3 || >=26.13.1')
    expect(banner.version).toBe('0.4.0-rc.2')
    expect(banner.metadata.protocol).toEqual({ major: 1, minor: 0 })
    expect(banner.capabilities).toEqual([])
    expect(banner.raw.startsWith('// dsh-exec-host-daemon ')).toBe(true)
  })

  it('rejects a banner that is not the first line', () => {
    expect(() => parseDaemonBanner(`import x from 'y'\n${BANNER}\n`)).toThrow(/dsh-exec-host-daemon/)
  })

  it('rejects a malformed banner, invalid JSON and a missing node range', () => {
    expect(() => parseDaemonBanner('// something else\n')).toThrow()
    expect(() => parseDaemonBanner('// dsh-exec-host-daemon {not json}\n')).toThrow(/JSON/)
    expect(() => parseDaemonBanner('// dsh-exec-host-daemon {"version":"x"}\n')).toThrow(/node/)
    expect(tryParseDaemonBanner('not a banner')).toBeUndefined()
  })

  it('rejects a banner longer than 4096 bytes', () => {
    const huge = `// dsh-exec-host-daemon {"node":"*","pad":"${'a'.repeat(5000)}"}`
    expect(() => parseDaemonBanner(`${huge}\n`)).toThrow(/4096/)
  })
})

describe('Node semver handling', () => {
  it('parses versions from node -v output', () => {
    expect(parseNodeVersion('v24.22.3\n')).toBe('v24.22.3')
    expect(parseNodeVersion('node v26.13.1')).toBe('v26.13.1')
    expect(parseNodeVersion('v22.19.0-rc.1')).toBe('v22.19.0-rc.1')
    expect(parseNodeVersion('command not found')).toBeUndefined()
    expect(parseNodeVersion('')).toBeUndefined()
  })

  it('evaluates the official daemon range', () => {
    const range = '^24.22.3 || >=26.13.1'
    expect(satisfiesNodeRange('v24.22.3', range)).toBe(true)
    expect(satisfiesNodeRange('24.22.4', range)).toBe(true)
    expect(satisfiesNodeRange('v24.22.2', range)).toBe(false)
    expect(satisfiesNodeRange('v25.0.0', range)).toBe(false)
    expect(satisfiesNodeRange('v26.13.0', range)).toBe(false)
    expect(satisfiesNodeRange('v26.13.1', range)).toBe(true)
    expect(satisfiesNodeRange('v27.0.0', range)).toBe(true)
    expect(satisfiesNodeRange('garbage', range)).toBe(false)
  })

  it('supports simple ranges, partial versions and wildcards', () => {
    expect(satisfiesNodeRange('v24.22.3', '>=24.0.0')).toBe(true)
    expect(satisfiesNodeRange('v22.1.0', '>=24.0.0')).toBe(false)
    expect(satisfiesNodeRange('v24.22.9', '~24.22.0')).toBe(true)
    expect(satisfiesNodeRange('v24.23.0', '~24.22.0')).toBe(false)
    expect(satisfiesNodeRange('v24.5.1', '24.x')).toBe(true)
    expect(satisfiesNodeRange('v25.0.0', '24.x')).toBe(false)
    expect(satisfiesNodeRange('v99.0.0', '*')).toBe(true)
    expect(satisfiesNodeRange('v24.0.0', '22 - 25')).toBe(true)
  })
})

describe('dynamic daemon loading', () => {
  it('loads daemon source through an injected resolver and computes SHA-256', async () => {
    const file = tempDaemon(SOURCE)
    const expected = createHash('sha256').update(SOURCE).digest('hex')
    const result = await loadExecHostDaemon({ resolve: () => pathToFileURL(file).href })
    expect(result.available).toBe(true)
    if (!result.available) return
    expect(result.path).toBe(file)
    expect(result.daemonPath).toBe(file)
    expect(result.source).toBe(SOURCE)
    expect(result.digest).toBe(expected)
    expect(result.sha256).toBe(expected)
    expect(result.digest12).toBe(expected.slice(0, 12))
    expect(result.banner.node).toBe('^24.22.3 || >=26.13.1')
    expect(result.node).toBe('^24.22.3 || >=26.13.1')
    expect(result.version).toBe('0.4.0-rc.2')
  })

  it('accepts a direct daemonPath override', async () => {
    const file = tempDaemon(SOURCE)
    const result = await loadExecHostDaemon({ daemonPath: file })
    expect(result.available).toBe(true)
  })

  it('returns available:false with a reason when resolution fails, without throwing', async () => {
    const result = await loadExecHostDaemon({
      resolve: () => { throw new Error('Cannot find package @deepseek-ai/dsh-exec-host') },
    })
    expect(result.available).toBe(false)
    if (result.available) return
    expect(result.reason).toMatch(/Cannot find package/)
  })

  it('returns available:false for a missing file or an invalid banner', async () => {
    const missing = await loadExecHostDaemon({ daemonPath: join(tmpdir(), 'definitely-no-such-hardssh-daemon.js') })
    expect(missing.available).toBe(false)

    const badFile = tempDaemon('console.log("no banner here")\n')
    const badBanner = await loadExecHostDaemon({ daemonPath: badFile })
    expect(badBanner.available).toBe(false)
    if (badBanner.available) return
    expect(badBanner.reason).toMatch(/dsh-exec-host-daemon/)

    const rejected = await loadExecHostDaemon({
      resolve: async () => { throw new Error('resolution exploded') },
    })
    expect(rejected.available).toBe(false)
  })

  it('never throws when the reader throws', async () => {
    const readFile = vi.fn(async () => { throw new Error('EACCES') })
    const result = await loadExecHostDaemon({ daemonPath: 'C:/some/daemon.js', readFile })
    expect(result.available).toBe(false)
    if (!result.available) expect(result.reason).toMatch(/EACCES/)
  })
})
