/** Direct and multi-hop ProxyJump dialing for SSH connections. */

import { Client, type ConnectConfig } from 'ssh2'
import {
  HostKeyMismatchError,
  HostKeyUnknownError,
  type HostKeyPolicy,
} from '../known-hosts.ts'
import type { SshHostEntry } from '../protocol.ts'
import type { HostStoreView } from '../../core.ts'
import {
  buildConnectConfig,
  connectOrForgetRejectedSecret,
  resolveEntryAuth,
  type HostKeyOutcome,
} from './auth.ts'
import type { EngineDeps, ResolvedEngineOptions } from './types.ts'

/** State needed to dial one target (and any ProxyJump chain). */
export interface DialContext {
  store: HostStoreView
  opts: ResolvedEngineOptions
  deps: EngineDeps
  hostKeyPolicy?: HostKeyPolicy
  sessionPasswords: ReadonlyMap<string, { password?: string; passphrase?: string }>
  forgetSessionPassword(alias: string): void
}

/**
 * Connect one ssh2 client (resolve on ready, reject on error/close). A hard
 * `timeoutMs` bounds the whole connect phase.
 */
function connectClient(
  config: ConnectConfig,
  timeoutMs: number,
  context: { outcome?: HostKeyOutcome | undefined } = {},
  signal?: AbortSignal,
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client()
    let settled = false
    let onAbort = (): void => {}
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      const err = new Error(`SSH connect to ${config.host}:${config.port} (${config.username}) timed out after ${timeoutMs} ms`)
      try { client.destroy() } catch { /* already closed */ }
      reject(err)
    }, timeoutMs)
    timer.unref?.()
    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const fail = (raw: Error): void => settle(() => {
      try { client.destroy() } catch { /* already closed */ }
      reject(rewriteHostKeyError(raw, context.outcome))
    })
    onAbort = (): void => {
      const error = signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('SSH connect aborted'), { name: 'AbortError' })
      fail(error)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    client.once('ready', () => settle(() => resolve(client)))
    // Permanent listener: post-ready errors belong to the pool, but an
    // unattended 'error' would otherwise crash the process.
    client.on('error', (error) => {
      if (settled) return
      fail(error instanceof Error ? error : new Error(String(error)))
    })
    client.once('close', () => fail(
      new Error(`SSH connection to ${config.host}:${config.port} (${config.username}) closed before ready`),
    ))
    try {
      client.connect(config)
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** Rewrite a raw connect failure into a typed host-key error when refused. */
function rewriteHostKeyError(raw: Error, outcome: HostKeyOutcome | undefined): Error {
  if (outcome?.check.kind === 'unknown') {
    return new HostKeyUnknownError(outcome.alias, outcome.check.fingerprintSha256)
  }
  if (outcome?.check.kind === 'mismatch') {
    return new HostKeyMismatchError(outcome.alias, outcome.check.expected, outcome.check.actual)
  }
  return raw
}

/**
 * Build one full jump chain for an entry: hop clients connected through in
 * order, each forwarding a stream to the next destination, ending with the
 * target client. Shared by the pool and standalone shell sessions.
 */
export async function connectChain(
  context: DialContext,
  entry: SshHostEntry,
  signal?: AbortSignal,
): Promise<{ client: Client; hops: Client[] }> {
  const { store, opts, deps, hostKeyPolicy, sessionPasswords, forgetSessionPassword } = context
  const hops: Client[] = []
  let sock: ConnectConfig['sock']
  // Defensive cycle guard against hand-edited configs.
  const walked = new Set<string>()
  const walk = (alias: string, path: string[]): void => {
    const at = path.indexOf(alias)
    if (at >= 0) throw new Error(`proxyJump cycle detected: ${[...path.slice(at), alias].join(' -> ')}`)
    if (walked.has(alias)) return
    walked.add(alias)
    const hopEntry = store.find(alias)
    if (hopEntry === undefined) return
    for (const next of hopEntry.proxyJump) walk(next, [...path, alias])
  }
  walk(entry.alias, [])
  // Expand each direct jump host's OWN ProxyJump chain leaf-first.
  const chain: string[] = []
  const expanded = new Set<string>()
  const expand = (alias: string): void => {
    if (expanded.has(alias)) return
    expanded.add(alias)
    const hopEntry = store.find(alias)
    if (hopEntry !== undefined) {
      for (const next of hopEntry.proxyJump) expand(next)
    }
    chain.push(alias)
  }
  for (const alias of entry.proxyJump) expand(alias)
  try {
    for (let index = 0; index < chain.length; index += 1) {
      signal?.throwIfAborted()
      const hopAlias = chain[index]!
      const hop = store.find(hopAlias)
      if (hop === undefined) {
        for (const client of hops) client.end()
        throw new Error(`proxyJump alias '${hopAlias}' not found —create it first`)
      }
      const hopOutcome: { outcome?: HostKeyOutcome | undefined } = {}
      const hopResolved = await resolveEntryAuth(hop, sessionPasswords, deps)
      const hopClient = await connectOrForgetRejectedSecret(
        hop,
        hopResolved === undefined ? undefined : hopResolved.kind === 'password'
          ? { password: hopResolved.password }
          : { passphrase: hopResolved.passphrase },
        connectClient(
          buildConnectConfig(hop, opts, sock, {
            hostKeyPolicy,
            hostKeyAlgorithms: opts.hostKeyAlgorithms,
            authOverride: hopResolved,
            setOutcome: (value) => { hopOutcome.outcome = value },
          }),
          opts.connectTimeoutMs,
          hopOutcome,
          signal,
        ),
        sessionPasswords,
        forgetSessionPassword,
      )
      hops.push(hopClient)
      const next = index + 1 < chain.length ? store.find(chain[index + 1]) : undefined
      const nextHost = next !== undefined ? next.host : entry.host
      const nextPort = next !== undefined ? next.port : entry.port
      sock = await new Promise<ConnectConfig['sock']>((resolve, reject) => {
        let settled = false
        const onAbort = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          for (const client of hops) client.end()
          reject(signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('proxyJump forwardOut aborted'), { name: 'AbortError' }))
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          for (const client of hops) client.end()
          reject(new Error(`proxyJump forwardOut on '${hopAlias}' timed out after ${opts.connectTimeoutMs} ms (target ${nextHost}:${nextPort})`))
        }, opts.connectTimeoutMs)
        timer.unref?.()
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted === true) {
          onAbort()
          return
        }
        hopClient.forwardOut('127.0.0.1', 0, nextHost, nextPort, (error, stream) => {
          if (settled) {
            if (stream !== undefined) {
              try { stream.close() } catch { /* already closed */ }
            }
            return
          }
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (error !== undefined) {
            for (const client of hops) client.end()
            reject(error)
          } else {
            resolve(stream)
          }
        })
      })
    }
    const targetOutcome: { outcome?: HostKeyOutcome | undefined } = {}
    const resolvedAuth = await resolveEntryAuth(entry, sessionPasswords, deps)
    const client = await connectOrForgetRejectedSecret(
      entry,
      resolvedAuth === undefined ? undefined : resolvedAuth.kind === 'password'
        ? { password: resolvedAuth.password }
        : { passphrase: resolvedAuth.passphrase },
      connectClient(
        buildConnectConfig(entry, opts, sock, {
          hostKeyPolicy,
          hostKeyAlgorithms: opts.hostKeyAlgorithms,
          authOverride: resolvedAuth,
          setOutcome: (value) => { targetOutcome.outcome = value },
        }),
        opts.connectTimeoutMs,
        targetOutcome,
        signal,
      ),
      sessionPasswords,
      forgetSessionPassword,
    )
    return { client, hops }
  } catch (error) {
    for (const client of hops) client.end()
    throw error
  }
}
