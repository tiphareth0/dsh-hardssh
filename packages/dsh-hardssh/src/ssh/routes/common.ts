/** Shared HTTP helpers, request guards, and upload staging for SSH routes. */

import { createWriteStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { SshEngine } from '../engine.ts'
import {
  HostKeyMismatchError,
  HostKeyUnknownError,
} from '../known-hosts.ts'
import { NeedsPasswordError } from '../engine.ts'
import type { ApiErrorBody } from '../protocol.ts'
import { isLoopbackRequest, readJsonBody as readJsonBodyResult, writeJson } from '../../host-http.ts'

/** Cap on JSON request bodies (host entries and exec payloads are small). */
export const MAX_JSON_BODY_BYTES = 64 * 1024

/** Cap on declared upload bodies (staged to disk before SFTP). */
export const DEFAULT_MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024

/** Route family dependencies. */
export interface SshRoutesDeps {
  /** The host store (CRUD; vault-backed for secrets). */
  store: import('../store.ts').SecureHostStore
  /** The engine (ops). */
  engine: SshEngine
  /** Host-key trust store (TOFU); absent → host-key verification disabled. */
  knownHosts?: import('../known-hosts.ts').KnownHostsStore
  /** Credential vault (optional; enables /api/dsh-ssh/vault endpoints). */
  vault?: import('../vault.ts').Vault
  /** SSH-bound workspace record source (host-delete reference check). */
  ledger?: import('../../runtime/workspace-projection.ts').WorkspaceStoreView
  /** Temp dir for upload/download staging (tests inject a sandbox). */
  stagingDir?: string
  /** Hard cap on ACTUAL upload bytes accepted (chunked requests included). */
  uploadLimitBytes?: number
  /** Called after a host PATCH/DELETE persisted, so derived caches can drop that alias. */
  onHostInvalidated?: (alias: string) => void
  /** Read-only compatibility/degradation registry (`/health` serves a copy). */
  health?: { snapshot: () => import('../protocol.ts').HardsshHealthSnapshot }
}

/** Every /api/dsh-ssh route plus the terminal upgrade, owned by one call. */
export interface SshRoutes {
  routes: WebRoute[]
  upgrade: WebUpgradeRoute
  /** Release this instance's terminal resources. Idempotent. */
  dispose: () => Promise<void>
}

/** Result of staging one upload body under a hard byte limit. */
export type StageUploadResult =
  | { ok: true; receivedBytes: number }
  | { ok: false; reason: 'too-large' | 'aborted' | 'request-error' | 'write-error'; receivedBytes: number; error: Error }

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** Abort one HTTP operation when its caller disconnects. */
export function requestAbort(req: IncomingMessage, res: ServerResponse): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = (message: string): void => {
    if (controller.signal.aborted) return
    controller.abort(Object.assign(new Error(message), { name: 'AbortError' }))
  }
  const onAborted = (): void => { abort('request aborted by the client') }
  const onRequestClose = (): void => {
    if (!req.complete) abort('request connection closed before completion')
  }
  const onResponseClose = (): void => {
    if (!res.writableFinished) abort('response connection closed before completion')
  }
  req.once('aborted', onAborted)
  req.once('close', onRequestClose)
  res.once('close', onResponseClose)
  return {
    signal: controller.signal,
    dispose: () => {
      req.off('aborted', onAborted)
      req.off('close', onRequestClose)
      res.off('close', onResponseClose)
    },
  }
}

/** Idempotent staging-file cleanup (ENOENT is fine; other errors surface). */
export async function removeStagingFile(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
}

/**
 * Stage a request body to `tmpPath` while enforcing a hard cap on the bytes
 * ACTUALLY received (Content-Length is only a fast-reject hint).
 */
export function stageUploadBody(req: IncomingMessage, tmpPath: string, limitBytes: number): Promise<StageUploadResult> {
  return new Promise((resolve) => {
    const sink = createWriteStream(tmpPath, { flags: 'wx' })
    let receivedBytes = 0
    let terminal = false
    let result: StageUploadResult | undefined
    const detachRequestListeners = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('error', onRequestError)
    }
    const resolveFailureAfterClose = (failure: Exclude<StageUploadResult, { ok: true }>): void => {
      if (terminal) return
      terminal = true
      result = failure
      detachRequestListeners()
      req.pause()
      if (!sink.destroyed) sink.destroy()
    }
    const onData = (chunk: Buffer | string): void => {
      if (terminal) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      receivedBytes += buffer.length
      if (receivedBytes > limitBytes) {
        resolveFailureAfterClose({ ok: false, reason: 'too-large', receivedBytes, error: new Error('upload body too large') })
        return
      }
      if (!sink.write(buffer)) {
        req.pause()
        sink.once('drain', () => { if (!terminal) req.resume() })
      }
    }
    const onEnd = (): void => {
      if (terminal) return
      detachRequestListeners()
      sink.end()
    }
    const onAborted = (): void => {
      resolveFailureAfterClose({ ok: false, reason: 'aborted', receivedBytes, error: new Error('upload aborted by the client') })
    }
    const onRequestError = (error: Error): void => {
      resolveFailureAfterClose({ ok: false, reason: 'request-error', receivedBytes, error: toError(error) })
    }
    sink.on('error', (error) => {
      resolveFailureAfterClose({ ok: false, reason: 'write-error', receivedBytes, error: toError(error) })
    })
    sink.on('finish', () => {
      if (terminal) return
      terminal = true
      detachRequestListeners()
      resolve({ ok: true, receivedBytes })
    })
    sink.on('close', () => {
      if (result === undefined) return
      const failure = result
      result = undefined
      void removeStagingFile(tmpPath).catch(() => undefined).then(() => resolve(failure))
    })
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('aborted', onAborted)
    req.once('error', onRequestError)
  })
}

/** 413 + connection: close so the sender cannot keep streaming into the socket. */
export function rejectUploadTooLarge(req: IncomingMessage, res: ServerResponse): void {
  const payload = JSON.stringify({ error: 'upload body too large' })
  res.writeHead(413, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'connection': 'close',
    'referrer-policy': 'no-referrer',
  })
  res.end(payload, () => {
    if (!req.socket.destroyed) req.socket.destroy()
  })
}

/**
 * Whether an upload failure happened before any payload reached the remote
 * (connect/auth/host-key/timeout), so cleanup must not dial the host again.
 */
export function isUploadConnectivityFailure(error: unknown): boolean {
  if (error instanceof NeedsPasswordError || error instanceof HostKeyUnknownError || error instanceof HostKeyMismatchError) return true
  if (error instanceof Error && error.name === 'AbortError') return false
  const message = error instanceof Error ? error.message : String(error)
  return /not connected|connect(?:ion)?|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|handshake|alias '.*' not found|All configured authentication methods failed|timed? ?out|timeout|proxyJump/i.test(message)
}

/**
 * THE error mapper for the SSH route family (B-14): one status policy and one
 * body shape everywhere.
 */
export function errorBody(error: unknown, redact?: (text: string) => string): ApiErrorBody {
  const safe = (text: string): string => redact?.(text) ?? text
  if (error instanceof HostKeyUnknownError) {
    return { error: safe(error.message), code: 'HOST_KEY_UNKNOWN', hostKeyFingerprint: error.fingerprintSha256 }
  }
  if (error instanceof HostKeyMismatchError) {
    return { error: safe(error.message), code: 'HOST_KEY_MISMATCH', hostKeyFingerprint: error.actual, hostKeyMismatch: { expected: error.expected, actual: error.actual } }
  }
  if (error instanceof NeedsPasswordError) {
    return { error: safe(error.message), code: 'NEEDS_PASSWORD', secret: error.secret }
  }
  return { error: safe(error instanceof Error ? error.message : String(error)) }
}

/** Read a JSON request body, collapsing every failure to `undefined`. */
export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const result = await readJsonBodyResult(req, MAX_JSON_BODY_BYTES)
  return result.ok ? result.body : undefined
}

/** Per-instance route-building context derived from SshRoutesDeps. */
export interface SshRouteContext {
  deps: SshRoutesDeps
  store: SshRoutesDeps['store']
  engine: SshEngine
  redact(text: string): string
  safeMessage(error: unknown): string
  safeErrorBody(error: unknown): ApiErrorBody
  guard(req: IncomingMessage, res: ServerResponse, method: string): boolean
  staging: string
  uploadLimitBytes: number
}

export function createRouteContext(deps: SshRoutesDeps, staging: string, uploadLimitBytes: number): SshRouteContext {
  const { store, engine } = deps
  const redact = typeof engine.redact === 'function' ? (text: string): string => engine.redact(text) : (text: string): string => text
  const safeMessage = (error: unknown): string => redact(error instanceof Error ? error.message : String(error))
  const safeErrorBody = (error: unknown): ApiErrorBody => errorBody(error, redact)
  const guard = (req: IncomingMessage, res: ServerResponse, method: string): boolean => {
    if (!isLoopbackRequest(req)) {
      writeJson(res, 403, { error: 'forbidden: loopback-only' })
      return false
    }
    if (req.method !== method) {
      writeJson(res, 405, { error: `method not allowed: ${req.method}` })
      return false
    }
    return true
  }
  return { deps, store, engine, redact, safeMessage, safeErrorBody, guard, staging, uploadLimitBytes }
}

export type { WebRoute, WebUpgradeRoute }
