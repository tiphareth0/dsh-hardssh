/**
 * Engine integration tests against the embedded ssh2 test server:
 * exec (success/exit codes/stderr/timeout), connection pooling and
 * reconnect, key auth, cluster, PTY shell, local-port-forward tunnel,
 * SFTP upload/download/ls, and the connection probe.
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SshEngine, buildConnectConfig, sshAgentConfig, NeedsPasswordError } from '../../src/ssh/engine.ts'
import { HostStore } from '../../src/ssh/store.ts'
import type { HostPayload } from '../../src/ssh/protocol.ts'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server.ts'
import { KnownHostsStore } from '../../src/ssh/known-hosts.ts'
import { HostKeyMismatchError, HostKeyUnknownError } from '../../src/ssh/known-hosts.ts'
import { isAuthDenied, isNotConnectedError } from '../../src/ssh/connection/manager.ts'
import { TestSshd } from './helpers/sshd.ts'

let server: TestSshServer
let store: HostStore
let engine: SshEngine
const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-engine-'))

/** Server-side live connections once the count stops changing (prior tests
 *  close sockets asynchronously; a raw snapshot makes leak assertions flaky). */
async function stableLiveClientCount(): Promise<number> {
  let last = server.liveClientCount
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    if (server.liveClientCount === last) return last
    last = server.liveClientCount
  }
  return last
}

function addHost(alias: string, overrides: Partial<HostPayload> = {}): void {
  store.create({
    alias,
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    ...overrides,
  } as HostPayload)
}

beforeAll(async () => {
  server = await TestSshServer.start()
  store = new HostStore(join(dir, 'hosts.json'))
  engine = new SshEngine(store, { idleTimeoutMs: 60_000, connectTimeoutMs: 5_000, defaultExecTimeoutMs: 5_000 })
})

afterAll(async () => {
  engine.dispose()
  await server.stop()
  rmSync(dir, { recursive: true, force: true })
})

describe('exec', () => {
  it('runs a command and captures stdout', async () => {
    addHost('exec-ok')
    const result = await engine.exec('exec-ok', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('hello')
    expect(result.durationMs).toBeGreaterThan(0)
  })

  it('redacts session credentials from stdout and stderr (leak guard)', async () => {
    addHost('exec-redact')
    // Registered under another alias: the leak guard is engine-wide, exactly
    // like a vault secret revealed for a different host.
    engine.setSessionPassword('other-host', { password: 'S3cret-Pa55word' })
    try {
      const result = await engine.exec('exec-redact', 'echo-secret')
      expect(result.stdout).not.toContain('S3cret-Pa55word')
      expect(result.stderr).not.toContain('S3cret-Pa55word')
      expect(result.stdout).toContain('[REDACTED]')
      expect(result.stderr).toContain('[REDACTED]')
    } finally {
      engine.clearSessionSecrets()
    }
    expect(engine.redact('S3cret-Pa55word')).toBe('S3cret-Pa55word')
  })

  it('chains an injected vault redactor into engine.redact (no connection needed)', () => {
    const bare = new SshEngine(store, undefined, {
      redactOutput: text => text.split('vault-only-secret').join('[REDACTED]'),
    })
    expect(bare.redact('vault-only-secret leaked')).toBe('[REDACTED] leaked')
    bare.dispose()
  })

  it('reports remote exit codes as failures', async () => {
    addHost('exec-code')
    const result = await engine.exec('exec-code', 'exit 7')
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(7)
  })

  it('captures stderr separately', async () => {
    addHost('exec-err')
    const result = await engine.exec('exec-err', 'out-and-err')
    expect(result.stdout).toContain('hello out')
    expect(result.stderr).toContain('hello err')
  })

  it('times out and reports timedOut', async () => {
    addHost('exec-timeout')
    const started = Date.now()
    const result = await engine.exec('exec-timeout', 'hang', 400)
    expect(result.timedOut).toBe(true)
    expect(result.success).toBe(false)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('fails cleanly for unknown aliases', async () => {
    await expect(engine.exec('nope', 'true')).rejects.toThrow(/not found/)
  })

  it('fails cleanly on authentication errors', async () => {
    addHost('exec-badauth', { auth: { kind: 'password', password: 'wrong' } })
    await expect(engine.exec('exec-badauth', 'true')).rejects.toThrow(/authentication/i)
  })

  it('closes earlier ProxyJump clients when a later hop fails authentication', async () => {
    addHost('jump-owned-1')
    addHost('jump-owned-2', { auth: { kind: 'password', password: 'wrong' } })
    addHost('jump-owned-target', { proxyJump: ['jump-owned-1', 'jump-owned-2'] })
    // Earlier tests' sockets close asynchronously (e.g. the failed-auth probe),
    // so measure a QUIESCENT baseline before asserting the chain leaves nothing.
    const baseline = await stableLiveClientCount()
    await expect(engine.exec('jump-owned-target', 'true', { retry: 'never' })).rejects.toThrow(/authentication/i)
    await vi.waitFor(() => expect(server.liveClientCount).toBe(baseline), { timeout: 5_000 })
  })
})

describe('connection pool', () => {
  it('reuses one connection across execs', async () => {
    addHost('pool-reuse')
    const before = server.connectCount
    await engine.exec('pool-reuse', 'true')
    await engine.exec('pool-reuse', 'echo hello')
    expect(server.connectCount).toBe(before + 1)
  })

  it('exposes live aliases and drops them after invalidation', async () => {
    addHost('conn-state')
    await engine.exec('conn-state', 'echo hello')
    expect(engine.connectedAliases()).toContain('conn-state')
    engine.connections.invalidate('conn-state', { mode: 'force' })
    expect(engine.connectedAliases()).not.toContain('conn-state')
  })

  it('drops the session password when its pooled connection is retired (P1-4)', async () => {
    addHost('secret-retire')
    // Establish the connection first: the session table takes precedence over
    // stored auth, so a placeholder secret must not be installed before it.
    await engine.exec('secret-retire', 'echo hello')
    engine.setSessionPassword('secret-retire', { password: 'S3cret-Pa55word' })
    engine.setSessionPassword('unrelated-host', { password: 'Other-Pa55word' })
    expect(engine.getSessionPassword('secret-retire')).toBeDefined()
    expect(engine.redact('S3cret-Pa55word')).toBe('[REDACTED]')

    // Retiring the transport ends the credential's documented lifetime: an idle
    // sweep must not leave it usable for the rest of the process. Redaction
    // follows, while unrelated aliases keep theirs.
    engine.connections.invalidate('secret-retire', { mode: 'force' })
    expect(engine.getSessionPassword('secret-retire')).toBeUndefined()
    expect(engine.redact('S3cret-Pa55word')).toBe('S3cret-Pa55word')
    expect(engine.getSessionPassword('unrelated-host')).toBeDefined()
    expect(engine.redact('Other-Pa55word')).toBe('[REDACTED]')
    engine.clearSessionSecrets()
  })

  it('keeps concurrent operations alive when one caller aborts (P1-1)', async () => {
    addHost('abort-scope')
    await engine.exec('abort-scope', 'true')
    const controller = new AbortController()
    const hung = engine.exec('abort-scope', 'hang', { timeoutMs: 30_000, retry: 'never', signal: controller.signal })
    const slow = engine.exec('abort-scope', 'slow echo')
    // Both channels are open on the SAME pooled transport before the abort.
    await new Promise(resolve => setTimeout(resolve, 50))
    controller.abort()

    await expect(hung).rejects.toMatchObject({ name: 'AbortError' })
    const survived = await slow
    expect(survived.success).toBe(true)
    expect(survived.stdout).toContain('slow done')
    // The shared transport must NOT have been retired by an unrelated abort.
    expect(engine.connectedAliases()).toContain('abort-scope')
  })

  it('retires a pooled transport once too many channels stay half-open (P1-1)', async () => {
    addHost('leak-retire')
    await engine.exec('leak-retire', 'true')
    expect(engine.connectedAliases()).toContain('leak-retire')

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      // Below the threshold the transport is kept: one slow peer must not cost
      // every other holder its connection.
      expect(engine.noteLeakedChannel('leak-retire')).toBe(false)
      expect(engine.connectedAliases()).toContain('leak-retire')

      let retired = false
      for (let i = 0; i < 8 && !retired; i += 1) retired = engine.noteLeakedChannel('leak-retire')
      expect(retired).toBe(true)
      expect(engine.connectedAliases()).not.toContain('leak-retire')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps a REPLACED password redacted while its connection may still be live (P1-2)', async () => {
    addHost('secret-rotate')
    await engine.exec('secret-rotate', 'echo hello')
    engine.setSessionPassword('secret-rotate', { password: 'First-Pa55word' })
    expect(engine.redact('First-Pa55word')).toBe('[REDACTED]')

    // Rotating the credential must not un-redact the value the connection that
    // was opened with it can still echo.
    engine.setSessionPassword('secret-rotate', { password: 'Second-Pa55word' })
    expect(engine.redact('Second-Pa55word')).toBe('[REDACTED]')
    expect(engine.redact('First-Pa55word')).toBe('[REDACTED]')

    // Retiring the connection releases both.
    engine.connections.invalidate('secret-rotate', { mode: 'force' })
    expect(engine.redact('First-Pa55word')).toBe('First-Pa55word')
    expect(engine.redact('Second-Pa55word')).toBe('Second-Pa55word')
    engine.clearSessionSecrets()
  })

  it('reconnects after the server drops the connection', async () => {
    addHost('pool-reconnect')
    await engine.exec('pool-reconnect', 'true')
    const before = server.connectCount
    server.killAllClients()
    await new Promise(resolve => setTimeout(resolve, 150))
    const result = await engine.exec('pool-reconnect', 'echo hello')
    expect(result.success).toBe(true)
    expect(server.connectCount).toBe(before + 1)
  })
})

describe('needs-password gate (deps.resolveSecrets path)', () => {
  const gateDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-gate-'))
  let gateEngine: SshEngine
  let gateStore: HostStore

  beforeAll(() => {
    gateStore = new HostStore(join(gateDir, 'hosts.json'))
    // Mirrors the deployed SecureHostStore in 'none' mode: a password-kind
    // host whose secret was stripped resolves to an empty credential.
    gateEngine = new SshEngine(
      gateStore,
      { idleTimeoutMs: 60_000, connectTimeoutMs: 5_000, defaultExecTimeoutMs: 5_000 },
      {
        resolveSecrets: async (entry) => ({
          kind: entry.auth.kind,
          keyPath: entry.auth.keyPath,
          password: undefined,
          passphrase: undefined,
        }),
      },
    )
  })

  afterAll(() => {
    gateEngine.dispose()
    rmSync(gateDir, { recursive: true, force: true })
  })

  it('throws NeedsPasswordError when resolveSecrets yields no password', async () => {
    gateStore.create({
      alias: 'gate-pw',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: 'ignored-inline' },
    } as HostPayload)
    await expect(gateEngine.exec('gate-pw', 'echo hello')).rejects.toBeInstanceOf(NeedsPasswordError)
  })

  it('connects once the session password is provided', async () => {
    gateEngine.setSessionPassword('gate-pw', { password: TEST_PASSWORD })
    const result = await gateEngine.exec('gate-pw', 'echo hello')
    expect(result.success).toBe(true)
  })

  it('throws NeedsPasswordError for an encrypted key without a passphrase', async () => {
    const keyFile = join(gateDir, 'encrypted.key')
    const blob = Buffer.from('openssh-key-v1\x00ciphername\x00bcrypt\x00kdf\x00kdfoptions\x00rest...').toString('base64')
    writeFileSync(keyFile, `-----BEGIN OPENSSH PRIVATE KEY-----\n${blob}\n-----END OPENSSH PRIVATE KEY-----\n`, 'utf8')
    gateStore.create({
      alias: 'gate-enc-key',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'key', keyPath: keyFile },
    } as HostPayload)
    await expect(gateEngine.exec('gate-enc-key', 'echo hello')).rejects.toBeInstanceOf(NeedsPasswordError)
  })

  it('does not gate a plain key (parse failure surfaces later, not needs-passphrase)', async () => {
    const keyFile = join(gateDir, 'plain.key')
    const blob = Buffer.from('openssh-key-v1\x00none\x00none\x00\x00rest...').toString('base64')
    writeFileSync(keyFile, `-----BEGIN OPENSSH PRIVATE KEY-----\n${blob}\n-----END OPENSSH PRIVATE KEY-----\n`, 'utf8')
    gateStore.create({
      alias: 'gate-plain-key',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'key', keyPath: keyFile },
    } as HostPayload)
    await expect(gateEngine.exec('gate-plain-key', 'echo hello')).rejects.not.toBeInstanceOf(NeedsPasswordError)
  })

  it('forgets a session password the server rejected, so the next attempt re-prompts', async () => {
    // Regression: a wrong session password used to stay in the session table
    // forever — the connect never reached 'ready', so nothing retired it, and
    // every later probe failed with "All configured authentication methods
    // failed" with no way back to the password dialog. A rejected credential
    // must be dropped so the next attempt is NEEDS_PASSWORD again.
    gateStore.create({
      alias: 'gate-reject',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: 'ignored-inline' },
    } as HostPayload)
    // A WRONG session password: the embedded server only accepts TEST_PASSWORD,
    // so this attempt is authentically denied.
    gateEngine.setSessionPassword('gate-reject', { password: 'wrong-password' })
    await gateEngine.test('gate-reject').catch(() => undefined)
    // The rejected credential was dropped by the connect path …
    expect(gateEngine.getSessionPassword('gate-reject')).toBeUndefined()
    // … so the next attempt is interactive again, not the same hard failure.
    await expect(gateEngine.test('gate-reject')).rejects.toBeInstanceOf(NeedsPasswordError)
  })
})

/**
 * ssh2 throws `Not connected` synchronously when the socket is already gone
 * (sleep, Wi-Fi drop, an unobserved keepalive timeout). Nothing reached the
 * server, so withClient replays the operation on a fresh connection instead of
 * failing a run that looks "connected" (the terminal uses its own transport).
 */
describe('isNotConnectedError', () => {
  it('matches the no-live-socket class only', () => {
    expect(isNotConnectedError(new Error('Not connected'))).toBe(true)
    expect(isNotConnectedError(new Error('client is not connected'))).toBe(true)
    expect(isNotConnectedError('Not connected')).toBe(true)
    expect(isNotConnectedError(new Error('All configured authentication methods failed'))).toBe(false)
    expect(isNotConnectedError(new Error('command timed out after 5000 ms'))).toBe(false)
    expect(isNotConnectedError(new Error('Channel open failure: administratively prohibited'))).toBe(false)
  })
})
describe('isAuthDenied', () => {
  it('detects credential rejection but never transport / timeout failures', () => {
    expect(isAuthDenied(new Error('All configured authentication methods failed'))).toBe(true)
    expect(isAuthDenied(new Error('Permission denied (publickey,password)'))).toBe(true)
    expect(isAuthDenied('Permission denied (keyboard-interactive)')).toBe(true)
    expect(isAuthDenied(new Error('connect ETIMEDOUT 10.0.0.5:22'))).toBe(false)
    expect(isAuthDenied(new Error('connect ECONNREFUSED 127.0.0.1:22'))).toBe(false)
    expect(isAuthDenied(new Error('Host key verification failed.'))).toBe(false)
  })
})

describe('key auth', () => {
  it('connects with a generated private key', async () => {
    addHost('key-auth', { auth: { kind: 'key', keyPath: server.keyPair.privateKey } })
    const result = await engine.exec('key-auth', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toContain('hello')
  })
})

describe('retry policy (P0-07)', () => {
  it('retries connection acquisition but runs the command exactly once', async () => {
    server.execRequests = []
    addHost('p0-07-acquire')
    server.failNextConnections(1)
    const result = await engine.exec('p0-07-acquire', 'printf once')
    expect(result.success).toBe(true)
    expect(result.stdout).toBe('once\n')
    expect(server.execRequests.filter(command => command === 'printf once')).toHaveLength(1)
  })

  it('never replays a command once the server accepted it (connect-only)', async () => {
    server.execRequests = []
    addHost('p0-07-replay')
    // replay-probe: the server records the command, then kills the transport.
    await engine.exec('p0-07-replay', 'replay-probe').catch(() => undefined)
    expect(server.execRequests.filter(command => command === 'replay-probe')).toHaveLength(1)
    // The broken connection is retired; the next independent exec reconnects.
    const next = await engine.exec('p0-07-replay', 'printf once')
    expect(next.success).toBe(true)
  })

  it('idempotent retry still never replays after the channel was accepted', async () => {
    server.execRequests = []
    addHost('p0-07-idem')
    await engine.exec('p0-07-idem', 'replay-probe', { retry: 'idempotent' }).catch(() => undefined)
    expect(server.execRequests.filter(command => command === 'replay-probe')).toHaveLength(1)
  })

  it('never retries at all under retry: never', async () => {
    server.execRequests = []
    addHost('p0-07-never')
    server.failNextConnections(1)
    await expect(engine.exec('p0-07-never', 'printf once', { retry: 'never' })).rejects.toThrow()
    expect(server.execRequests.filter(command => command === 'printf once')).toHaveLength(0)
  })
})

describe('cluster', () => {
  it('runs one command on every matched host concurrently', async () => {
    addHost('cluster-a')
    addHost('cluster-b')
    addHost('cluster-c', { environment: 'staging' })
    // The store accumulates hosts from every test; scope by explicit aliases.
    const aliases = ['cluster-a', 'cluster-b', 'cluster-c']
    const results = await engine.cluster({ command: 'echo hello', aliases })
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.ok).toBe(true)
      expect(result.stdout).toContain('hello')
    }
    const scoped = await engine.cluster({ command: 'true', aliases: ['cluster-a'] })
    expect(scoped).toHaveLength(1)
    expect(scoped[0]?.alias).toBe('cluster-a')
    const staging = await engine.cluster({ command: 'true', aliases, environment: 'staging' })
    expect(staging).toHaveLength(1)
    expect(staging[0]?.alias).toBe('cluster-c')
    const none = await engine.cluster({ command: 'true', aliases, environment: 'production' })
    expect(none).toHaveLength(0)
  })

  it('keeps the result order aligned with the requested aliases', async () => {
    // The store insertion order is cluster-a/b/c; requesting them in reverse
    // must yield results in the REQUESTED order, not the store/completion
    // order (results are written into pre-sized slots by index).
    const reversed = ['cluster-c', 'cluster-b', 'cluster-a']
    const results = await engine.cluster({ command: 'echo hello', aliases: reversed })
    expect(results.map(result => result.alias)).toEqual(reversed)
  })

  it('rejects an explicit alias batch before executing when one alias is unknown', async () => {
    addHost('cluster-preflight-known')
    const exec = vi.spyOn(engine, 'exec')
    try {
      await expect(engine.cluster({
        command: 'echo must-not-run',
        aliases: ['cluster-preflight-known', 'cluster-preflight-typo'],
      })).rejects.toThrow(/cluster-preflight-typo.*not found/)
      expect(exec).not.toHaveBeenCalled()
    } finally {
      exec.mockRestore()
    }
  })
})

describe('cluster typed failures (B-14)', () => {
  /** One-host engine over a stub store: per-host failures need no network. */
  function clusterEngine(): SshEngine {
    const entry = {
      alias: 'cluster-host',
      host: '127.0.0.1',
      port: 22,
      user: 'u',
      auth: { kind: 'password' as const, password: 'pw' },
      proxyJump: [],
      tags: [],
      createdAt: 0,
      updatedAt: 0,
    }
    return new SshEngine({ find: () => entry, list: () => [entry] } as never)
  }

  it('keeps the legacy error string and adds the typed interactive failure fields', async () => {
    const failing = clusterEngine()
    const exec = vi.spyOn(failing, 'exec')
    try {
      exec.mockRejectedValueOnce(new NeedsPasswordError('cluster-host', 'passphrase'))
      const [needsSecret] = await failing.cluster({ command: 'echo hello' })
      expect(needsSecret).toMatchObject({ alias: 'cluster-host', ok: false, code: 'NEEDS_PASSWORD', secret: 'passphrase' })
      expect(needsSecret!.error).toContain('cluster-host')

      exec.mockRejectedValueOnce(new HostKeyUnknownError('cluster-host', 'SHA256:abc'))
      const [unknown] = await failing.cluster({ command: 'echo hello' })
      expect(unknown).toMatchObject({ code: 'HOST_KEY_UNKNOWN', hostKeyFingerprint: 'SHA256:abc' })

      exec.mockRejectedValueOnce(new HostKeyMismatchError('cluster-host', 'SHA256:old', 'SHA256:new'))
      const [mismatch] = await failing.cluster({ command: 'echo hello' })
      expect(mismatch).toMatchObject({ code: 'HOST_KEY_MISMATCH', expected: 'SHA256:old', actual: 'SHA256:new' })

      exec.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      const [aborted] = await failing.cluster({ command: 'echo hello' })
      expect(aborted!.code).toBe('ABORTED')
    } finally {
      failing.dispose()
    }
  })

  it('marks a timed-out command with the TIMEOUT code', async () => {
    const timingOut = clusterEngine()
    const exec = vi.spyOn(timingOut, 'exec')
    try {
      exec.mockResolvedValueOnce({
        success: false,
        exitCode: null,
        timedOut: true,
        stdout: '',
        stderr: '',
        durationMs: 5,
        error: 'command timed out after 1 ms',
      })
      const [entry] = await timingOut.cluster({ command: 'echo hello' })
      expect(entry).toMatchObject({ ok: false, timedOut: true, code: 'TIMEOUT' })
    } finally {
      timingOut.dispose()
    }
  })

  it('redacts session credentials from cluster failure output', async () => {
    const leaking = clusterEngine()
    leaking.setSessionPassword('cluster-host', { password: 'S3cret-Pa55word' })
    const exec = vi.spyOn(leaking, 'exec')
    try {
      exec.mockRejectedValueOnce(new Error('auth failed for S3cret-Pa55word'))
      const [entry] = await leaking.cluster({ command: 'echo hello' })
      expect(entry!.code).toBe('ERROR')
      expect(entry!.error).toContain('[REDACTED]')
      expect(JSON.stringify(entry)).not.toContain('S3cret-Pa55word')
    } finally {
      leaking.dispose()
    }
  })
})

describe('shell', () => {
  it('opens a PTY, echoes input, resizes, and exits', async () => {
    addHost('shell-host')
    const session = await engine.openShell('shell-host', { cols: 80, rows: 24 })
    const outputs: string[] = []
    let exited = false
    session.onData = (data) => outputs.push(data.toString('utf8'))
    session.onExit = () => { exited = true }
    await new Promise(resolve => setTimeout(resolve, 200))
    // Bidirectional flow: input written to the shell is echoed back.
    session.send('ping\r')
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(outputs.join('')).toContain('ping')
    session.resize(100, 30)
    await new Promise(resolve => setTimeout(resolve, 100))
    session.close()
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(exited).toBe(true)
  })
})

describe('tunnel', () => {
  it('forwards a local port to the remote echo server', async () => {
    addHost('tunnel-host')
    const tunnel = await engine.startTunnel('tunnel-host', { remotePort: server.echoPort })
    expect(tunnel.localPort).toBeGreaterThan(0)
    expect(engine.listTunnels()).toHaveLength(1)
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(tunnel.localPort, '127.0.0.1')
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('tunnel echo timed out')) }, 3_000)
      socket.on('connect', () => socket.write('ping-through-tunnel'))
      socket.on('data', (chunk: Buffer) => {
        clearTimeout(timer)
        socket.destroy()
        resolve(chunk.toString('utf8'))
      })
      socket.on('error', (error) => { clearTimeout(timer); reject(error) })
    })
    expect(reply).toBe('ping-through-tunnel')
    const record = (engine as unknown as {
      tunnelService: { tunnels: Map<string, { sockets: Set<unknown> }> }
    }).tunnelService.tunnels.get(tunnel.id)
    await vi.waitFor(() => expect(record?.sockets.size).toBe(0))
    expect(engine.stopTunnel(tunnel.id)).toBe(true)
    expect(engine.listTunnels()).toHaveLength(0)
  })

  it('marks tunnels failed when the transport dies and stop stays idempotent (P0-08)', async () => {
    addHost('p0-08-fail')
    const info = await engine.startTunnel('p0-08-fail', { remotePort: server.echoPort })
    expect(info.state).toBe('forwarding')
    server.killAllClients()
    // Let the client 'close' propagate to the failure handler.
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(engine.listTunnels().find(tunnel => tunnel.id === info.id)?.state).toBe('failed')
    const failedRecord = (engine as unknown as {
      tunnelService: { tunnels: Map<string, { lease: { released: boolean } }> }
    }).tunnelService.tunnels.get(info.id)
    expect(failedRecord?.lease.released).toBe(true)
    expect(engine.stopTunnel(info.id)).toBe(true)
    expect(engine.stopTunnel(info.id)).toBe(false)
    expect(engine.listTunnels()).toHaveLength(0)
  })
})

describe.skipIf(process.platform === 'win32' || !existsSync('/usr/sbin/sshd'))('sftp (real sshd)', () => {
  it('uploads, lists, and downloads files', async () => {
    const sshd = await TestSshd.start()
    try {
      store.create({
        alias: 'sftp-real',
        host: '127.0.0.1',
        port: sshd.port,
        user: process.env.USER ?? 'root',
        auth: { kind: 'key', keyPath: sshd.clientKey },
      })
      const remoteDir = join(sshd.root, 'up')
      const local = join(sshd.root, 'payload.txt')
      const content = 'sftp roundtrip payload ' + Math.random()
      writeFileSync(local, content, 'utf8')

      const uploaded = await engine.upload('sftp-real', local, join(remoteDir, 'payload.txt'), false)
      expect(uploaded.bytes).toBe(content.length)

      const listing = await engine.ls('sftp-real', remoteDir)
      expect(listing.some(entry => entry.name === 'payload.txt' && entry.type === 'file')).toBe(true)

      const downloaded = await engine.download('sftp-real', join(remoteDir, 'payload.txt'), join(sshd.root, 'out.txt'))
      expect(downloaded.bytes).toBe(content.length)
      expect(readFileSync(join(sshd.root, 'out.txt'), 'utf8')).toBe(content)
    } finally {
      sshd.stop()
    }
  })

  it('readFile / writeFile round-trip with mtime conflict detection', async () => {
    const sshd = await TestSshd.start()
    try {
      store.create({
        alias: 'sftp-files',
        host: '127.0.0.1',
        port: sshd.port,
        user: process.env.USER ?? 'root',
        auth: { kind: 'key', keyPath: sshd.clientKey },
      })
      const path = join(sshd.root, 'ws', 'notes.txt')
      const written = await engine.writeFile('sftp-files', path, Buffer.from('first', 'utf8'))
      expect(written.mtime).toBeGreaterThan(0)

      const read = await engine.readFile('sftp-files', path)
      expect(read.content.toString('utf8')).toBe('first')
      expect(read.size).toBe(5)

      // A stale expected mtime must be rejected before any byte is written.
      await expect(engine.writeFile('sftp-files', path, Buffer.from('second', 'utf8'), written.mtime - 1000))
        .rejects.toThrow(/mtime conflict/)

      const fresh = await engine.writeFile('sftp-files', path, Buffer.from('second', 'utf8'), written.mtime)
      expect(fresh.mtime).toBeGreaterThan(0)
      expect((await engine.readFile('sftp-files', path)).content.toString('utf8')).toBe('second')

      const stats = await engine.stat('sftp-files', path)
      expect(stats.type).toBe('file')
    } finally {
      sshd.stop()
    }
  })

  it('mkdir / rename / rm handle files and recursive directories', async () => {
    const sshd = await TestSshd.start()
    try {
      store.create({
        alias: 'sftp-tree',
        host: '127.0.0.1',
        port: sshd.port,
        user: process.env.USER ?? 'root',
        auth: { kind: 'key', keyPath: sshd.clientKey },
      })
      const base = join(sshd.root, 'tree')
      await engine.mkdir('sftp-tree', join(base, 'a', 'b'))
      await engine.writeFile('sftp-tree', join(base, 'a', 'b', 'x.txt'), Buffer.from('x', 'utf8'))

      await engine.rename('sftp-tree', join(base, 'a', 'b', 'x.txt'), join(base, 'a', 'b', 'y.txt'))
      expect((await engine.readFile('sftp-tree', join(base, 'a', 'b', 'y.txt'))).content.toString('utf8')).toBe('x')

      // Removing a non-empty directory without recursive must fail.
      await expect(engine.rm('sftp-tree', join(base, 'a'), false)).rejects.toThrow(/recursive/)
      await engine.rm('sftp-tree', join(base, 'a'), true)
      await expect(engine.stat('sftp-tree', join(base, 'a'))).rejects.toThrow()
    } finally {
      sshd.stop()
    }
  })

  it('rename overwrites an existing target (posix-rename extension; OpenSSH refuses plain SSH_FXP_RENAME overwrite)', async () => {
    // Regression found against a real OpenSSH 9.2 sshd: editing an existing
    // remote file published its staging file with a plain SSH_FXP_RENAME,
    // which modern OpenSSH refuses when the target exists. SftpService.rename
    // must use the posix-rename@openssh.com extension for the overwrite.
    const sshd = await TestSshd.start()
    try {
      store.create({
        alias: 'sftp-overwrite',
        host: '127.0.0.1',
        port: sshd.port,
        user: process.env.USER ?? 'root',
        auth: { kind: 'key', keyPath: sshd.clientKey },
      })
      const base = join(sshd.root, 'overwrite')
      await engine.mkdir('sftp-overwrite', base)
      const target = join(base, 'app.txt')
      await engine.writeFile('sftp-overwrite', target, Buffer.from('first', 'utf8'))
      const staging = join(base, 'staging.tmp')
      await engine.writeFile('sftp-overwrite', staging, Buffer.from('second', 'utf8'))
      // A real OpenSSH sftp-server would reject a plain SSH_FXP_RENAME over an
      // existing target; with the posix-rename extension this must succeed.
      await engine.rename('sftp-overwrite', staging, target)
      expect((await engine.readFile('sftp-overwrite', target)).content.toString('utf8')).toBe('second')
    } finally {
      sshd.stop()
    }
  })
})


describe('cluster filters', () => {
  it('matches hosts carrying ALL requested tags', async () => {
    addHost('tag-web', { tags: ['web'] })
    addHost('tag-both', { tags: ['web', 'staging'] })
    addHost('tag-staging', { tags: ['staging'] })
    const results = await engine.cluster({ command: 'true', tags: ['web', 'staging'] })
    expect(results.map(r => r.alias)).toEqual(['tag-both'])
  })

  it('rejects invalid maxWorkers', async () => {
    await expect(engine.cluster({ command: 'true', maxWorkers: 0 })).rejects.toThrow(/maxWorkers/)
    await expect(engine.cluster({ command: 'true', maxWorkers: -2 })).rejects.toThrow(/maxWorkers/)
  })
})

describe('tunnel safety', () => {
  it('rejects out-of-range ports', async () => {
    addHost('tun-port')
    await expect(engine.startTunnel('tun-port', { remotePort: 0 })).rejects.toThrow(/remotePort/)
    await expect(engine.startTunnel('tun-port', { remotePort: 70_000 })).rejects.toThrow(/remotePort/)
    await expect(engine.startTunnel('tun-port', { remotePort: 22, localPort: 0 })).rejects.toThrow(/localPort/)
  })

  it('rolls back the connection when the local port is taken', async () => {
    addHost('tun-conflict')
    const blocker = createServer(() => undefined)
    await new Promise<void>((resolve) => { blocker.listen(0, '127.0.0.1', resolve) })
    const takenPort = (blocker.address() as AddressInfo).port
    await expect(
      engine.startTunnel('tun-conflict', { remotePort: server.echoPort, localPort: takenPort }),
    ).rejects.toThrow()
    expect(engine.listTunnels()).toHaveLength(0)
    // The failed tunnel must not pin a leaked connection: exec still works.
    const result = await engine.exec('tun-conflict', 'true')
    expect(result.success).toBe(true)
    await new Promise<void>((resolve) => { blocker.close(() => resolve()) })
  })

  it('stops tunnels scoped by alias', async () => {
    addHost('tun-a')
    addHost('tun-b')
    const a = await engine.startTunnel('tun-a', { remotePort: server.echoPort })
    const b = await engine.startTunnel('tun-b', { remotePort: server.echoPort })
    const stopped = engine.stopAllTunnels('tun-a')
    expect(stopped).toBe(1)
    expect(engine.listTunnels().map(t => t.id)).toEqual([b.id])
    expect(engine.stopTunnel(b.id)).toBe(true)
    expect(engine.listTunnels()).toHaveLength(0)
  })
})

describe('shell isolation', () => {
  it('shell sessions use their own connection and never disturb pooled execs', async () => {
    addHost('shell-iso')
    await engine.exec('shell-iso', 'true')
    const before = server.connectCount
    const session = await engine.openShell('shell-iso', { cols: 80, rows: 24 })
    // Opening the shell must not reuse the pooled connection.
    expect(server.connectCount).toBe(before + 1)
    session.close()
    await new Promise(resolve => setTimeout(resolve, 300))
    const result = await engine.exec('shell-iso', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toContain('hello')
    // The exec reused the ORIGINAL pooled connection (no new connect).
    expect(server.connectCount).toBe(before + 1)
  })
})

describe('sweep safety', () => {
  it('does not sweep an in-flight exec past the idle timeout', async () => {
    addHost('sweep-exec')
    const engine2 = new SshEngine(store, { idleTimeoutMs: 300, defaultExecTimeoutMs: 2_000 })
    try {
      let resolved = false
      const pending = engine2.exec('sweep-exec', 'hang', 1_500).then(result => {
        resolved = true
        return result
      })
      await new Promise(resolve => setTimeout(resolve, 800))
      // Still running well past the idle timeout: the sweep must not kill it.
      expect(resolved).toBe(false)
      const result = await pending
      expect(result.timedOut).toBe(true)
    } finally {
      engine2.dispose()
    }
  })
})

describe('upload path rules', () => {
  it('rejects relative remote paths', async () => {
    addHost('rel-path')
    await expect(
      engine.upload('rel-path', join(process.cwd(), 'package.json'), 'relative/dir/file.txt', false),
    ).rejects.toThrow(/absolute/)
  })
})

describe('probe', () => {
  it('reports a working connection', async () => {
    addHost('probe-host')
    const result = await engine.test('probe-host')
    expect(result.ok).toBe(true)
    expect(result.latencyMs).toBeGreaterThan(0)
  })

  it('reports failures', async () => {
    addHost('probe-bad', { auth: { kind: 'password', password: 'nope' } })
    const result = await engine.test('probe-bad')
    expect(result.ok).toBe(false)
    expect(result.error).toBeDefined()
  })
})

describe('proxyJump cycle guard', () => {
  it('rejects a hand-edited cyclic chain before connecting', async () => {
    // The store guards create/update, but the JSON file can be hand-edited:
    // connectChain must detect the loop before opening any connection.
    addHost('cyc-a', { proxyJump: ['cyc-b'] })
    const file = JSON.parse(readFileSync(store.path, 'utf8')) as { hosts: Array<Record<string, unknown>> }
    file.hosts.push({
      alias: 'cyc-b',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
      proxyJump: ['cyc-a'],
      createdAt: 0,
      updatedAt: 0,
    })
    writeFileSync(store.path, JSON.stringify(file, null, 2) + '\n', 'utf8')
    await expect(engine.exec('cyc-a', 'true')).rejects.toThrow(/cycle/)
  })
})

describe('host-key TOFU (Phase A)', () => {
  const tofuDir = mkdtempSync(join(tmpdir(), 'dsh-ssh-tofu-'))
  let khStore: KnownHostsStore
  let tofuEngine: SshEngine
  let tofuStore: HostStore

  function addTofuHost(alias: string): void {
    tofuStore.create({
      alias,
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
    } as HostPayload)
  }

  beforeAll(() => {
    khStore = new KnownHostsStore(join(tofuDir, 'known.json'))
    tofuStore = new HostStore(join(tofuDir, 'hosts.json'))
    tofuEngine = new SshEngine(tofuStore, { idleTimeoutMs: 60_000, connectTimeoutMs: 5_000, defaultExecTimeoutMs: 5_000 }, { knownHosts: khStore })
  })

  afterAll(() => {
    tofuEngine.dispose()
    rmSync(tofuDir, { recursive: true, force: true })
  })

  it('refuses an unknown host with a typed error and records pending, then connects after trust', async () => {
    addTofuHost('tofu-1')
    // First connect: host key unknown 鈫?refused with fingerprint; no credential sent.
    await expect(tofuEngine.exec('tofu-1', 'echo hello')).rejects.toBeInstanceOf(HostKeyUnknownError)
    const record = khStore.lookup('tofu-1')
    expect(record?.status).toBe('pending')
    expect(record?.fingerprint).toMatch(/^SHA256:/)

    // Trust via the store, then connect succeeds.
      khStore.trust('tofu-1', record!.fingerprint)
    const result = await tofuEngine.exec('tofu-1', 'echo hello')
    expect(result.success).toBe(true)
  })

  it('rejects a changed fingerprint (mismatch)', async () => {
      addTofuHost('tofu-2')
      await expect(tofuEngine.exec('tofu-2', 'echo hello')).rejects.toBeInstanceOf(HostKeyUnknownError)
      const initialRecord = khStore.lookup('tofu-2')!
      khStore.trust('tofu-2', initialRecord.fingerprint)
    await tofuEngine.exec('tofu-2', 'echo hello')
    // Tamper the stored fingerprint -> mismatch. Invalidate the pooled
    // connection so the next connect re-runs the hostVerifier against the
    // (now wrong) stored fingerprint.
    const record = khStore.lookup('tofu-2')
    if (record !== undefined) record.fingerprint = 'SHA256:' + 'a'.repeat(43)
    tofuEngine.connections.invalidate('tofu-2', { mode: 'force' })
    await expect(tofuEngine.exec('tofu-2', 'echo hello')).rejects.toBeInstanceOf(HostKeyMismatchError)
  })

  it('re-trusts after forget (key rotation path)', async () => {
    addTofuHost('tofu-3')
    await expect(tofuEngine.exec('tofu-3', 'echo hello')).rejects.toBeInstanceOf(HostKeyUnknownError)
      khStore.trust('tofu-3', khStore.lookup('tofu-3')!.fingerprint)
    await tofuEngine.exec('tofu-3', 'echo hello')
    khStore.forget('tofu-3')
    tofuEngine.connections.invalidate('tofu-3', { mode: 'force' })
    await expect(tofuEngine.exec('tofu-3', 'echo hello')).rejects.toBeInstanceOf(HostKeyUnknownError)
    khStore.observe('tofu-3', { host: '127.0.0.1', port: server.port, keyType: 'ssh-ed25519', fingerprintSha256: server.hostKeyFingerprintSha256 })
      khStore.trust('tofu-3', server.hostKeyFingerprintSha256)
    const result = await tofuEngine.exec('tofu-3', 'echo hello')
    expect(result.success).toBe(true)
  })

  it('test() rethrows host-key errors instead of flattening them (GUI dialogs)', async () => {
    addTofuHost('tofu-probe')
    await expect(tofuEngine.test('tofu-probe')).rejects.toBeInstanceOf(HostKeyUnknownError)
  })
})

describe('session password table (VSCode-style, memory-only)', () => {
  it('holds a password for the session and wipes it on dispose', () => {
    const localStore = new HostStore(join(dir, 'session-hosts.json'))
    const localEngine = new SshEngine(localStore, {})
    try {
      localEngine.setSessionPassword('sess', { password: 'tmp-secret' })
      expect(localEngine.getSessionPassword('sess')).toMatchObject({ password: 'tmp-secret' })
      localEngine.dispose()
      expect(localEngine.getSessionPassword('sess')).toBeUndefined()
    } finally {
      localEngine.dispose()
    }
  })
})

describe('key/agent auth config (buildConnectConfig)', () => {
  const opts = { connectTimeoutMs: 5000, keepaliveIntervalMs: 0 }
  const savedSock = process.env.SSH_AUTH_SOCK

  function entryWith(auth: { kind: 'key'; keyPath?: string }): Parameters<typeof buildConnectConfig>[0] {
    return {
      alias: 'agent-test',
      host: '127.0.0.1',
      port: 22,
      user: 'u',
      auth: { kind: 'key' as const, keyPath: auth.keyPath },
      proxyJump: [],
      tags: [],
      createdAt: 0,
      updatedAt: 0,
    }
  }

  afterEach(() => {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = savedSock
  })

  it('sshAgentConfig prefers SSH_AUTH_SOCK when set', () => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    expect(sshAgentConfig()).toBe('/tmp/agent.sock')
  })

  it('sshAgentConfig returns undefined without a socket (any platform)', () => {
    delete process.env.SSH_AUTH_SOCK
    expect(sshAgentConfig()).toBeUndefined()
  })

  it('key host with a path reads the key and still offers the agent', () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'dsh-ssh-agent-'))
    const keyFile = join(dir2, 'id_test')
    writeFileSync(keyFile, 'PRIVATE KEY MATERIAL', 'utf8')
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    const config = buildConnectConfig(entryWith({ kind: 'key', keyPath: keyFile }), opts)
    expect(config.privateKey).toBe('PRIVATE KEY MATERIAL')
    expect(config.agent).toBe('/tmp/agent.sock')
    rmSync(dir2, { recursive: true, force: true })
  })

  it('key host without a key path relies on the agent when no default key exists', () => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    // The default-key probe is the test seam: this machine has ~/.ssh/id_rsa, and
    // a default key now outranks the agent (OpenSSH order), so it must be
    // suppressed for the agent-only branch to be observable.
    const config = buildConnectConfig(entryWith({ kind: 'key' }), opts, undefined, { defaultKeyPath: () => undefined })
    expect(config.privateKey).toBeUndefined()
    expect(config.agent).toBe('/tmp/agent.sock')
    expect(config.authHandler).toEqual(['agent'])
  })

  it('key host without a path and without an agent throws a precise error', () => {
    delete process.env.SSH_AUTH_SOCK
    expect(() => buildConnectConfig(entryWith({ kind: 'key' }), opts, undefined, { defaultKeyPath: () => undefined }))
      .toThrow(/private key not found/)
  })

    it('falls back to an OpenSSH default key before the agent', () => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
    const defaultKey = join(mkdtempSync(join(tmpdir(), 'dsh-default-key-')), 'id_ed25519')
    writeFileSync(defaultKey, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n')
    const config = buildConnectConfig(entryWith({ kind: 'key' }), opts, undefined, { defaultKeyPath: () => defaultKey })
    expect(config.privateKey).toContain('OPENSSH PRIVATE KEY')
    // Key material outranks the agent; the agent stays as the next rung.
      expect(config.authHandler).toEqual(['publickey', 'agent'])
    })

    it('B3: a password host never loads a default private key (even an encrypted one)', () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
      const defaultKey = join(mkdtempSync(join(tmpdir(), 'dsh-enc-default-')), 'id_ed25519')
      writeFileSync(defaultKey, '-----BEGIN ENCRYPTED PRIVATE KEY-----\nfake\n-----END ENCRYPTED PRIVATE KEY-----\n')
      const entry = { ...entryWith({ kind: 'key' }), auth: { kind: 'password' as const, password: 'pw' } }
      const config = buildConnectConfig(entry, opts, undefined, { defaultKeyPath: () => defaultKey })
      expect(config.privateKey).toBeUndefined()
      expect(config.password).toBe('pw')
    })

    it('B3: an explicit but missing keyPath throws instead of silently using a default key', () => {
      delete process.env.SSH_AUTH_SOCK
      const defaultKey = join(mkdtempSync(join(tmpdir(), 'dsh-default-key-')), 'id_ed25519')
      writeFileSync(defaultKey, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n')
      expect(() => buildConnectConfig(entryWith({ kind: 'key', keyPath: join(tmpdir(), 'no-such-key') }), opts, undefined, { defaultKeyPath: () => defaultKey }))
        .toThrow(/private key not found/)
    })

    it('B3: an encrypted PKCS#8 default key is skipped when the agent can authenticate, else prompts', () => {
      const dir2 = mkdtempSync(join(tmpdir(), 'dsh-pkcs8-default-'))
      const defaultKey = join(dir2, 'id_ed25519')
      writeFileSync(defaultKey, '-----BEGIN ENCRYPTED PRIVATE KEY-----\nfake\n-----END ENCRYPTED PRIVATE KEY-----\n')
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock'
      const skipped = buildConnectConfig(entryWith({ kind: 'key' }), opts, undefined, { defaultKeyPath: () => defaultKey })
      expect(skipped.privateKey).toBeUndefined()
      expect(skipped.agent).toBe('/tmp/agent.sock')
      expect(skipped.authHandler).toEqual(['agent'])

      delete process.env.SSH_AUTH_SOCK
      expect(() => buildConnectConfig(entryWith({ kind: 'key' }), opts, undefined, { defaultKeyPath: () => defaultKey }))
        .toThrow(NeedsPasswordError)

      // With the passphrase supplied the encrypted default key is used.
      const withPass = { ...entryWith({ kind: 'key' }), auth: { kind: 'key' as const, passphrase: 'pp' } }
      const used = buildConnectConfig(withPass, opts, undefined, { defaultKeyPath: () => defaultKey })
      expect(used.privateKey).toContain('ENCRYPTED PRIVATE KEY')
      expect(used.passphrase).toBe('pp')
    })
  })

describe('host-key algorithm whitelist (EngineOptions is the single source)', () => {
  it('applies EngineOptions.hostKeyAlgorithms to the real handshake', async () => {
    addHost('algo-allowed')
    const allowed = new SshEngine(store, {
      connectTimeoutMs: 5_000,
      defaultExecTimeoutMs: 5_000,
      hostKeyAlgorithms: ['ssh-ed25519'],
    })
    try {
      const result = await allowed.exec('algo-allowed', 'echo hello')
      expect(result.success).toBe(true)
      expect(result.stdout).toContain('hello')
    } finally {
      allowed.dispose()
    }

    addHost('algo-refused')
    const refused = new SshEngine(store, {
      connectTimeoutMs: 5_000,
      defaultExecTimeoutMs: 5_000,
      // The embedded test server offers only an ed25519 host key, so a
      // whitelist without it must fail during the handshake. That proves the
      // option — not a deleted EngineDeps duplicate — reaches ssh2.
      hostKeyAlgorithms: ['ssh-dss'],
    })
    try {
      await expect(refused.exec('algo-refused', 'echo hello')).rejects.toThrow(/algorithm|handshake|matching/i)
    } finally {
      refused.dispose()
    }
  })
})
