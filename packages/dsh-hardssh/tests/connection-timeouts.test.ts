/**
 * Connection budgets: a first connection to a far host routinely exceeds the
 * old 15s handshake / 10s probe, which users saw as a spurious "timed out".
 * The resolver must also refuse values that would disable the timeout (0/NaN)
 * or pin a dead host for hours.
 */
import { describe, expect, it } from 'vitest'
import { resolveConnectionTimeouts, resolveIdleTimeout } from '../src/index.ts'
import { DEFAULTS } from '../src/ssh/connection/manager.ts'

describe('resolveConnectionTimeouts', () => {
  it('defaults to a longer first-connect budget than the old 15s/10s', () => {
    expect(resolveConnectionTimeouts()).toEqual({ connectTimeoutMs: 30_000, probeTimeoutMs: 20_000, sftpOpenTimeoutMs: 30_000 })
    expect(resolveConnectionTimeouts({})).toEqual({ connectTimeoutMs: 30_000, probeTimeoutMs: 20_000, sftpOpenTimeoutMs: 30_000 })
    // The engine defaults agree with the plugin defaults.
    expect(DEFAULTS.connectTimeoutMs).toBe(30_000)
    expect(DEFAULTS.probeTimeoutMs).toBe(20_000)
    // A busy host can take longer than the old 15s to spawn sftp-server.
    expect(DEFAULTS.sftpOpenTimeoutMs).toBe(30_000)
    // Idle close is OFF by default: retiring a transport drops the session password.
    expect(DEFAULTS.idleTimeoutMs).toBe(0)
  })

  it('honours configured values', () => {
    expect(resolveConnectionTimeouts({ connectTimeoutMs: 45_000, probeTimeoutMs: 25_000, sftpOpenTimeoutMs: 60_000 }))
      .toEqual({ connectTimeoutMs: 45_000, probeTimeoutMs: 25_000, sftpOpenTimeoutMs: 60_000 })
  })

  it('clamps unsafe values instead of disabling the timeout', () => {
    expect(resolveConnectionTimeouts({ connectTimeoutMs: 0, probeTimeoutMs: 0, sftpOpenTimeoutMs: 0 }))
      .toEqual({ connectTimeoutMs: 5_000, probeTimeoutMs: 5_000, sftpOpenTimeoutMs: 5_000 })
    expect(resolveConnectionTimeouts({ connectTimeoutMs: -1, probeTimeoutMs: Number.NaN }))
      .toEqual({ connectTimeoutMs: 5_000, probeTimeoutMs: 20_000, sftpOpenTimeoutMs: 30_000 })
    expect(resolveConnectionTimeouts({ connectTimeoutMs: 60 * 60_000, probeTimeoutMs: Number.POSITIVE_INFINITY, sftpOpenTimeoutMs: 60 * 60_000 }))
      .toEqual({ connectTimeoutMs: 10 * 60_000, probeTimeoutMs: 20_000, sftpOpenTimeoutMs: 120_000 })
    expect(resolveConnectionTimeouts({ connectTimeoutMs: '30000', probeTimeoutMs: undefined }))
      .toEqual({ connectTimeoutMs: 30_000, probeTimeoutMs: 20_000, sftpOpenTimeoutMs: 30_000 })
  })
})
describe('resolveIdleTimeout', () => {
  it('keeps connections open by default (0 = never)', () => {
    expect(resolveIdleTimeout()).toBe(0)
    expect(resolveIdleTimeout({})).toBe(0)
    expect(resolveIdleTimeout({ idleTimeoutMs: 0 })).toBe(0)
    expect(resolveIdleTimeout({ idleTimeoutMs: Number.NaN })).toBe(0)
    expect(resolveIdleTimeout({ idleTimeoutMs: -5 })).toBe(0)
    expect(resolveIdleTimeout({ idleTimeoutMs: '60000' })).toBe(0)
  })

  it('clamps a configured budget to 1 min – 24 h', () => {
    expect(resolveIdleTimeout({ idleTimeoutMs: 1_000 })).toBe(60_000)
    expect(resolveIdleTimeout({ idleTimeoutMs: 30 * 60_000 })).toBe(30 * 60_000)
    expect(resolveIdleTimeout({ idleTimeoutMs: 48 * 60 * 60_000 })).toBe(24 * 60 * 60_000)
  })
})
