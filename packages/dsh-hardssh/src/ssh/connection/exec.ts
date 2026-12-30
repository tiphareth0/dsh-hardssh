/** Retry/replay coordination, exec fan-out, probes, and output redaction. */

import type { Client } from 'ssh2'
import { holdLeaseUntilSettled, type ClientLease } from './lease.ts'
import type { SshConnectionService } from './pool.ts'
import { HostKeyMismatchError, HostKeyUnknownError } from '../known-hosts.ts'
import { NeedsPasswordError } from './auth.ts'
import type { ClusterResult, ExecResult, SshHostEntry, TestResult } from '../protocol.ts'
import type { HostStoreView } from '../../core.ts'
import type { ExecOptions, OperationControl, ResolvedEngineOptions, WithClientOptions } from './types.ts'

/**
 * The client had no live socket when the request was submitted. ssh2 throws
 * `Not connected` synchronously — nothing reached the server, so replaying the
 * operation on a fresh connection is safe even for non-idempotent work.
 */
export function isNotConnectedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not connected/i.test(message) || /client is not connected/i.test(message)
}

/**
 * Run `fn` with a live client for `alias`, with separate connect-retry and
 * operation-replay policies.
 */
export async function withClientOperation<T>(
  connectionPool: SshConnectionService,
  alias: string,
  fn: (client: Client, control: OperationControl) => Promise<T>,
  options: WithClientOptions = {},
): Promise<T> {
  const retryPolicy = options.retryPolicy ?? 'connect-only'
  const configuredAttempts = options.attempts ?? 3
  if (!Number.isInteger(configuredAttempts) || configuredAttempts < 1) {
    throw new Error('withClient attempts must be a positive integer')
  }
  const maxAttempts = retryPolicy === 'never' ? 1 : configuredAttempts
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let lease: ClientLease
    // Acquisition sits outside the operation try: an acquire failure means fn
    // never ran, so retrying is safe.
    try {
      lease = await connectionPool.acquire(alias, { kind: 'operation', signal: options.signal })
    } catch (error) {
      lastError = error
      if (options.signal?.aborted === true || retryPolicy === 'never' || attempt === maxAttempts) {
        throw error instanceof Error ? error : new Error(String(error))
      }
      continue
    }

    let committed = false
    const control: OperationControl = {
      markCommitted: (): void => { committed = true },
      signal: options.signal,
    }

    // The lease is released when the OPERATION settles, never when the caller
    // stops waiting.
    try {
      let operation: Promise<T>
      try {
        operation = Promise.resolve(fn(lease.client, control))
      } catch (error) {
        lease.release()
        throw error
      }
      const tracked = holdLeaseUntilSettled(lease, operation)
      void tracked.catch(() => undefined)
      if (options.signal === undefined) return await tracked
      const signal = options.signal
      return await new Promise<T>((resolve, reject) => {
        let settled = false
        const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
        const onAbort = (): void => {
          if (settled) return
          settled = true
          cleanup()
          const error = signal.reason instanceof Error ? signal.reason : Object.assign(new Error('SSH operation aborted'), { name: 'AbortError' })
          // Retire the transport only when this lease is the LAST holder.
          if (lease.holdsOnlyLease()) {
            lease.markBroken(error)
            try { lease.client.end() } catch { /* already closed */ }
          }
          reject(error)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          onAbort()
          return
        }
        tracked.then(
          value => {
            if (settled) return
            settled = true
            cleanup()
            resolve(value)
          },
          error => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          },
        )
      })
    } catch (error) {
      lastError = error
      const aborted = options.signal?.aborted === true
      if (!aborted) lease.markBroken(error)
      const mayReplay = !committed
        && attempt < maxAttempts
        && (retryPolicy === 'idempotent' || isNotConnectedError(error))
      if (!mayReplay) {
        throw error instanceof Error ? error : new Error(String(error))
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** Redact credentials known to this session and the optional vault guard. */
export function redactText(
  text: string,
  sensitiveOutputs: ReadonlySet<string>,
  redactOutput?: (value: string) => string,
): string {
  let output = redactOutput?.(text) ?? text
  for (const value of [...sensitiveOutputs].sort((a, b) => b.length - a.length)) {
    output = output.split(value).join('[REDACTED]')
  }
  return output
}

export interface ClusterContext {
  store: HostStoreView
  opts: ResolvedEngineOptions
  executor: (alias: string, command: string, options?: ExecOptions) => Promise<ExecResult>
  redact(text: string): string
}

/** Run one command against many hosts concurrently. */
export async function clusterHosts(
  context: ClusterContext,
  options: {
    command: string
    aliases?: string[]
    environment?: string
    tags?: string[]
    timeoutMs?: number
    maxWorkers?: number
    signal?: AbortSignal
  },
): Promise<ClusterResult[]> {
  let targets: SshHostEntry[] = context.store.list()
  if (options.aliases !== undefined && options.aliases.length > 0) {
    // Reject the whole batch before executing anything when any alias is unknown.
    const byAlias = new Map(targets.map(entry => [entry.alias, entry]))
    const unknown = options.aliases.filter(alias => !byAlias.has(alias))
    if (unknown.length > 0) {
      throw new Error(`alias '${unknown.join("', '")}' not found — no cluster commands were executed`)
    }
    targets = options.aliases.map(alias => byAlias.get(alias)!)
  }
  if (options.environment !== undefined && options.environment !== '') {
    targets = targets.filter(entry => entry.environment === options.environment)
  }
  if (options.tags !== undefined && options.tags.length > 0) {
    targets = targets.filter(entry => options.tags!.every(tag => entry.tags.includes(tag)))
  }
  if (targets.length === 0) return []
  if (options.maxWorkers !== undefined && (!Number.isInteger(options.maxWorkers) || options.maxWorkers < 1)) {
    throw new Error('maxWorkers must be a positive integer')
  }
  const requestedWorkers = options.maxWorkers ?? context.opts.defaultMaxWorkers
  const workers = Math.min(requestedWorkers, 64, targets.length)
  const results = new Array<ClusterResult>(targets.length)
  const queue = targets.map((entry, index) => ({ entry, index }))
  const run = async (): Promise<void> => {
    while (queue.length > 0) {
      const { entry, index } = queue.shift()!
      try {
        const result = await context.executor(entry.alias, options.command, { timeoutMs: options.timeoutMs, signal: options.signal })
        results[index] = {
          alias: entry.alias,
          ok: result.success,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: result.durationMs,
          ...(result.success || result.timedOut !== true ? {} : { code: 'TIMEOUT' as const }),
        }
      } catch (error) {
        results[index] = classifyClusterFailure(entry.alias, error, context.redact)
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => run()))
  return results
}

/** Classify one per-host cluster failure with typed, secret-free fields. */
export function classifyClusterFailure(
  alias: string,
  error: unknown,
  redact: (text: string) => string,
): ClusterResult {
  const message = redact(error instanceof Error ? error.message : String(error))
  const base: ClusterResult = { alias, ok: false, error: message }
  if (error instanceof NeedsPasswordError) {
    return { ...base, code: 'NEEDS_PASSWORD', secret: error.secret }
  }
  if (error instanceof HostKeyUnknownError) {
    return { ...base, code: 'HOST_KEY_UNKNOWN', hostKeyFingerprint: error.fingerprintSha256 }
  }
  if (error instanceof HostKeyMismatchError) {
    return { ...base, code: 'HOST_KEY_MISMATCH', expected: error.expected, actual: error.actual }
  }
  if (error instanceof Error && error.name === 'AbortError') return { ...base, code: 'ABORTED' }
  if (/alias '.*' not found/.test(message)) return { ...base, code: 'ALIAS_NOT_FOUND' }
  if (/timed? ?out|timeout/i.test(message)) return { ...base, code: 'TIMEOUT' }
  return { ...base, code: 'ERROR' }
}

export interface TestContext {
  opts: ResolvedEngineOptions
  executor: (alias: string, command: string, options?: ExecOptions) => Promise<ExecResult>
  redact(text: string): string
}

/** Probe connectivity: connect, run `true`, close. Typed errors propagate. */
export async function testHost(context: TestContext, alias: string, signal?: AbortSignal): Promise<TestResult> {
  const started = Date.now()
  try {
    const probe = (): Promise<ExecResult> =>
      context.executor(alias, 'true', { timeoutMs: context.opts.probeTimeoutMs, retry: 'idempotent', signal })
    let result = await probe()
    // A channel closed without an exit status is a transport hiccup, not an
    // answer about the host; retry once on a fresh channel.
    if (!result.success && result.exitCode === null && result.timedOut !== true) {
      result = await probe()
    }
    if (result.success) return { ok: true, latencyMs: result.durationMs }
    const detail = result.stderr.trim()
    if (result.timedOut === true) {
      return { ok: false, latencyMs: result.durationMs, error: `probe timed out after ${context.opts.probeTimeoutMs} ms` }
    }
    if (result.exitCode === null) {
      return {
        ok: false,
        latencyMs: result.durationMs,
        error: detail === ''
          ? 'the session channel closed before the probe reported an exit code'
          : `the session channel closed before the probe reported an exit code: ${detail}`,
      }
    }
    return {
      ok: false,
      latencyMs: result.durationMs,
      error: `remote exit code ${result.exitCode}${detail === '' ? '' : `: ${detail}`}`,
    }
  } catch (error) {
    if (error instanceof NeedsPasswordError || error instanceof HostKeyUnknownError || error instanceof HostKeyMismatchError) {
      throw error
    }
    return { ok: false, latencyMs: Date.now() - started, error: context.redact(error instanceof Error ? error.message : String(error)) }
  }
}
