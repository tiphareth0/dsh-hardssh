/** SSH authentication chain, key detection, and connect-config building. */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Client, ConnectConfig } from 'ssh2'
import { expandHome } from '../store.ts'
import type { HostKeyPolicy, HostKeyCheck } from '../known-hosts.ts'
import type { SshHostEntry } from '../protocol.ts'
import type { EngineDeps, EngineOptions, ResolvedAuthDeps } from './types.ts'

export interface HostKeyOutcome {
  alias: string
  check: HostKeyCheck
}

/**
 * Thrown when a connection needs a password/passphrase that is not yet
 * available in this session (secretStorage='none' and the user hasn't entered
 * it yet). The GUI intercepts this and prompts for the credential.
 */
export class NeedsPasswordError extends Error {
  /** Which secret the connection needs: 'password' or 'passphrase'. */
  readonly secret: 'password' | 'passphrase'
  constructor(alias: string, secret: 'password' | 'passphrase') {
    super(`SSH 连接 '${alias}' 需要${secret === 'password' ? '密码' : '密钥口令'}，请先输入一次（在本次运行内复用、只存于内存不落盘；进程退出、认证被拒或主机配置变更后需重新输入）`)
    this.name = 'NeedsPasswordError'
    this.secret = secret
  }
}

/**
 * Resolve the ssh-agent socket to offer to ssh2 (zero-input key auth).
 * Exported for tests.
 */
export function sshAgentConfig(): string | undefined {
  const sock = process.env.SSH_AUTH_SOCK
  if (sock !== undefined && sock.trim() !== '') return sock
  // Windows OpenSSH publishes its agent as a named pipe and never sets SSH_AUTH_SOCK.
  if (process.platform === 'win32') {
    const pipe = '\\\\.\\pipe\\openssh-ssh-agent'
    if (existsSync(pipe)) return pipe
  }
  return undefined
}

/** Default private keys OpenSSH tries, in its own preference order. */
export const DEFAULT_PRIVATE_KEY_NAMES = ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_dsa'] as const

/** The first existing default private key in a directory, or undefined. */
export function defaultPrivateKeyPath(sshDir = join(homedir(), '.ssh')): string | undefined {
  for (const name of DEFAULT_PRIVATE_KEY_NAMES) {
    const candidate = join(sshDir, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Detect whether an OpenSSH/PEM private key file is passphrase-encrypted. */
export function keyNeedsPassphrase(keyPath: string): boolean {
  try {
    const text = readFileSync(keyPath, 'utf8')
    if (/Proc-Type:\s*4,ENCRYPTED/i.test(text)) return true
    if (text.includes('-----BEGIN ENCRYPTED PRIVATE KEY-----')) return true
    if (text.includes('OPENSSH PRIVATE KEY')) {
      const base64 = text.replace(/-----[^-]*-----/g, '').replace(/\s+/g, '')
      const header = Buffer.from(base64, 'base64').toString('latin1', 0, 512)
      return header.includes('bcrypt')
    }
    return false
  } catch {
    return false
  }
}

/**
 * Build the ssh2 connect config for one entry (key read from disk). Exported
 * for tests and reused by direct and ProxyJump connections.
 */
export function buildConnectConfig(
  entry: SshHostEntry,
  options: Pick<Required<EngineOptions>, 'connectTimeoutMs' | 'keepaliveIntervalMs'>,
  sock?: ConnectConfig['sock'],
  buildContext: {
    hostKeyPolicy?: HostKeyPolicy
    hostKeyAlgorithms?: string[]
    /** Writes the verified/refused outcome back to the caller's capture slot. */
    setOutcome?: (value: HostKeyOutcome) => void
    /** Vault-resolved authentication (overrides entry.auth secrets). */
    authOverride?: ResolvedAuthDeps
    /** Test seam: default-key lookup; production reads the user's ~/.ssh. */
    defaultKeyPath?: () => string | undefined
  } = {},
): ConnectConfig {
  const config: ConnectConfig = {
    host: entry.host,
    port: entry.port,
    username: entry.user,
    readyTimeout: options.connectTimeoutMs,
    keepaliveInterval: options.keepaliveIntervalMs,
    keepaliveCountMax: 3,
  }
  if (sock !== undefined) config.sock = sock
  const agent = sshAgentConfig()
  if (agent !== undefined) config.agent = agent
  if (buildContext.hostKeyPolicy !== undefined) {
    config.hostVerifier = (serverKey: Buffer) => {
      const check = buildContext.hostKeyPolicy!.check(entry.alias, serverKey, { host: entry.host, port: entry.port })
      buildContext.setOutcome?.({ alias: entry.alias, check })
      return check.kind === 'trusted'
    }
  }
  if (buildContext.hostKeyAlgorithms !== undefined && buildContext.hostKeyAlgorithms.length > 0) {
    config.algorithms = { serverHostKey: buildContext.hostKeyAlgorithms as import('ssh2').ServerHostKeyAlgorithm[] }
  }
  const auth = buildContext.authOverride
    ?? { kind: entry.auth.kind, keyPath: entry.auth.keyPath, password: entry.auth.password, passphrase: entry.auth.passphrase }
  if (auth.kind === 'password') {
    config.password = auth.password
  }
  // Key material selection:
  // - password-kind hosts never auto-load ~/.ssh/id_* default keys;
  // - an explicit configured key always wins and must exist;
  // - only key-kind hosts without an explicit key probe default keys.
  const explicitKeyPath = auth.keyPath !== undefined && auth.keyPath !== ''
  const hasOtherAuth = (config.password !== undefined && config.password !== '') || agent !== undefined
  let keyPath: string | undefined
  let keyPassphrase: string | undefined
  if (explicitKeyPath) {
    const explicit = expandHome(auth.keyPath!)
    if (!existsSync(explicit)) {
      throw new Error(`private key not found: '${auth.keyPath}' (configured keyPath/IdentityFile; not falling back to default keys)`)
    }
    keyPath = explicit
    keyPassphrase = auth.passphrase
  } else if (auth.kind === 'key') {
    const candidate = (buildContext.defaultKeyPath ?? defaultPrivateKeyPath)()
    if (candidate !== undefined) {
      const passphrase = auth.passphrase
      if (keyNeedsPassphrase(candidate) && (passphrase === undefined || passphrase === '')) {
        if (!hasOtherAuth) throw new NeedsPasswordError(entry.alias, 'passphrase')
        // Skip the encrypted default key when another auth method is available.
      } else {
        keyPath = candidate
        keyPassphrase = passphrase
      }
    }
  }
  if (keyPath !== undefined) {
    config.privateKey = readFileSync(keyPath, 'utf8')
    if (keyPassphrase !== undefined && keyPassphrase !== '') config.passphrase = keyPassphrase
  } else if (auth.kind === 'key' && agent === undefined) {
    if (config.password === undefined || config.password === '') {
      throw new Error(`private key not found: '${auth.keyPath ?? '(unset)'}' and no ssh-agent is available (set SSH_AUTH_SOCK, or configure a key path)`)
    }
  }
  // Authentication ORDER: keys first, then the agent, then the password.
  const methods: Array<'publickey' | 'agent' | 'password'> = []
  if (config.privateKey !== undefined) methods.push('publickey')
  if (config.agent !== undefined) methods.push('agent')
  if (config.password !== undefined) methods.push('password')
  if (methods.length > 0) config.authHandler = methods
  return config
}

/** An SSH authentication denial: the credential itself was rejected. */
export function isAuthDenied(error: unknown): boolean {
  return /all configured authentication methods failed|permission denied/i.test(
    error instanceof Error ? error.message : String(error),
  )
}

/**
 * Whether an auth denial may drop the session credential stored for an alias.
 * Only the exact credential the failed attempt carried qualifies.
 */
export function shouldForgetSessionSecret(
  attempted: { password?: string; passphrase?: string } | undefined,
  current: { password?: string; passphrase?: string } | undefined,
  authDenied: boolean,
): boolean {
  if (!authDenied || attempted === undefined || current === undefined) return false
  const hasValue = (value: string | undefined): boolean => value !== undefined && value !== ''
  if (!hasValue(attempted.password) && !hasValue(attempted.passphrase)) return false
  if (hasValue(attempted.password) && current.password !== attempted.password) return false
  if (hasValue(attempted.passphrase) && current.passphrase !== attempted.passphrase) return false
  return true
}

/**
 * Resolve an entry's authentication for one connect: session password table
 * first, then vault/deps.resolveSecrets, then the inline store entry.
 */
export async function resolveEntryAuth(
  entry: SshHostEntry,
  sessionPasswords: ReadonlyMap<string, { password?: string; passphrase?: string }>,
  deps: Pick<EngineDeps, 'resolveSecrets'>,
): Promise<ResolvedAuthDeps | undefined> {
  const session = sessionPasswords.get(entry.alias)
  const sessionOverride = session !== undefined
    ? {
      kind: entry.auth.kind,
      keyPath: entry.auth.keyPath,
      password: session.password,
      passphrase: session.passphrase,
    } satisfies ResolvedAuthDeps
    : undefined
  if (sessionOverride !== undefined) return sessionOverride

  let resolved: ResolvedAuthDeps | undefined
  if (deps.resolveSecrets !== undefined) {
    resolved = await deps.resolveSecrets(entry).catch((error: unknown) => {
      throw error instanceof Error ? error : new Error(String(error))
    })
  } else {
    const auth = entry.auth
    if (auth.kind === 'password') {
      resolved = { kind: 'password', password: auth.password }
    } else {
      resolved = auth.passphrase !== undefined && auth.passphrase !== ''
        ? { kind: 'key', keyPath: auth.keyPath, passphrase: auth.passphrase }
        : { kind: 'key', keyPath: auth.keyPath }
    }
  }

  // Credential gate: surface NEEDS_PASSWORD / NEEDS_PASSPHRASE when no usable
  // secret is available, instead of a raw ssh2 auth failure.
  if (resolved?.kind === 'password' && (resolved.password === undefined || resolved.password === '')) {
    const hasKeyMaterial = resolved.keyPath !== undefined && resolved.keyPath !== '' && existsSync(expandHome(resolved.keyPath))
    if (!hasKeyMaterial && sshAgentConfig() === undefined) {
      throw new NeedsPasswordError(entry.alias, 'password')
    }
  }
  if (resolved?.kind === 'key' && resolved.passphrase === undefined && resolved.keyPath !== undefined) {
    const keyPath = expandHome(resolved.keyPath)
    if (keyPath !== '' && existsSync(keyPath) && keyNeedsPassphrase(keyPath)) {
      throw new NeedsPasswordError(entry.alias, 'passphrase')
    }
  }
  return resolved
}

/**
 * Run one connect attempt and, on an authentication denial while a
 * session-scoped credential was in play, forget that alias's session password
 * so the next attempt re-prompts.
 */
export async function connectOrForgetRejectedSecret(
  entry: SshHostEntry,
  attempted: { password?: string; passphrase?: string } | undefined,
  attempt: Promise<Client>,
  sessionPasswords: ReadonlyMap<string, { password?: string; passphrase?: string }>,
  forgetSessionPassword: (alias: string) => void,
): Promise<Client> {
  const alias = entry.alias
  try {
    return await attempt
  } catch (error) {
    if (shouldForgetSessionSecret(attempted, sessionPasswords.get(alias), isAuthDenied(error))) {
      forgetSessionPassword(alias)
    }
    if (isAuthDenied(error) && entry.auth.kind === 'password' && attempted?.password === undefined) {
      throw new NeedsPasswordError(alias, 'password')
    }
    throw error
  }
}
