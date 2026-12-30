/** Streaming upload (NDJSON progress) and download routes. */

import { createReadStream } from 'node:fs'
import { join, posix } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SSH_API } from '../protocol.ts'
import { queryParam, writeJson } from '../../host-http.ts'
import {
  isUploadConnectivityFailure,
  rejectUploadTooLarge,
  removeStagingFile,
  requestAbort,
  stageUploadBody,
  toError,
  type SshRouteContext,
} from './common.ts'

export function sftpRoutes(ctx: SshRouteContext): WebRoute[] {
  const { store, engine, staging, uploadLimitBytes, redact, safeErrorBody } = ctx
  return [
    // --------------------------------------------------------- upload
    {
      kind: 'exact',
      path: SSH_API.upload,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        const remotePath = queryParam(url, 'remotePath')
        if (alias === undefined || remotePath === undefined) {
          writeJson(res, 400, { error: 'alias and remotePath query parameters are required' })
          return
        }
        // Validate alias/path before honouring Content-Length or buffering bytes.
        // Check both store and engine (which merges live ~/.ssh/config) so
        // ~/.ssh/config-only hosts can upload too.
        if (store.find(alias) === undefined && engine.find(alias) === undefined) {
          writeJson(res, 404, { error: `unknown SSH host '${alias}'` })
          return
        }
        if (remotePath === '' || !remotePath.startsWith('/') || /[\0\r\n]/.test(remotePath)) {
          writeJson(res, 400, { error: `remotePath must be an absolute remote path (got '${remotePath}')` })
          return
        }
        // Content-Length is only a fast-reject hint, never proof of actual size.
        const contentLengthHeader = req.headers['content-length']
        const declaredBytes = typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : Number.NaN
        if (Number.isFinite(declaredBytes) && declaredBytes > uploadLimitBytes) {
          rejectUploadTooLarge(req, res)
          return
        }
        const suffix = randomBytes(6).toString('hex')
        const tmp = join(staging, `upload-${suffix}`)
        // Upload into a sibling partial first; rename publishes the target.
        const remotePartial = `${remotePath}.dsh-upload-${suffix}.partial`
        const request = requestAbort(req, res)

        // Stage and validate the WHOLE body before starting the NDJSON 200.
        const staged = await stageUploadBody(req, tmp, uploadLimitBytes)
        if (!staged.ok) {
          request.dispose()
          if (staged.reason === 'too-large') {
            if (!res.headersSent) {
              rejectUploadTooLarge(req, res)
            } else {
              res.destroy()
            }
            return
          }
          if (!res.headersSent && !res.destroyed) {
            writeJson(res, staged.reason === 'aborted' ? 400 : 500, { error: redact(staged.error.message) })
          } else if (!res.destroyed) {
            res.destroy(staged.error)
          }
          return
        }

        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-cache',
          'referrer-policy': 'no-referrer',
        })
        let responseClosed = false
        let remoteUploadStarted = false
        let commitStarted = false
        let committed = false
        let skipRemoteCleanup = false
        const emit = (line: unknown): void => {
          if (responseClosed || res.destroyed || res.writableEnded) return
          try { res.write(`${JSON.stringify(line)}\n`) } catch { responseClosed = true }
        }
        const onResponseClose = (): void => { responseClosed = true }
        res.once('close', onResponseClose)

        try {
          request.signal.throwIfAborted()
          emit({ type: 'progress', progress: { phase: 'connecting', file: remotePath, transferred: 0, total: staged.receivedBytes, percent: 0 } })
          remoteUploadStarted = true
          const outcome = await engine.upload(alias, tmp, remotePartial, false, progress => {
            emit({ type: 'progress', progress: { ...progress, file: remotePath } })
          }, request.signal)
          request.signal.throwIfAborted()
          // Any loss after this frame has true result-unknown semantics.
          commitStarted = true
          emit({ type: 'commit' })
          await engine.rename(alias, remotePartial, remotePath, request.signal)
          committed = true
          emit({ type: 'result', ok: true, transferredBytes: outcome.bytes })
        } catch (error) {
          if (!commitStarted && !request.signal.aborted && isUploadConnectivityFailure(error)) {
            skipRemoteCleanup = true
          }
          const body = request.signal.aborted
            ? commitStarted
              ? { error: 'upload connection closed after commit began; the remote result is unknown', code: 'RESULT_UNKNOWN' }
              : { error: 'upload aborted before commit; the remote destination was not published', code: 'ABORTED' }
            : safeErrorBody(error)
          emit({
            type: 'result',
            ok: false,
            error: body.error,
            ...(body.code !== undefined ? { code: body.code } : {}),
            ...('secret' in body && body.secret !== undefined ? { secret: body.secret } : {}),
            ...('hostKeyFingerprint' in body && body.hostKeyFingerprint !== undefined ? { hostKeyFingerprint: body.hostKeyFingerprint } : {}),
          })
        } finally {
          if (remoteUploadStarted && !committed && !skipRemoteCleanup) {
            await engine.rm(alias, remotePartial, false).catch(() => undefined)
          }
          await removeStagingFile(tmp).catch(() => undefined)
          request.dispose()
          res.off('close', onResponseClose)
          if (!responseClosed && !res.destroyed && !res.writableEnded) {
            try { res.end() } catch { /* client gone */ }
          }
        }
      },
    },
    // ------------------------------------------------------- download
    {
      kind: 'exact',
      path: SSH_API.download,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'GET')) return
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        const remotePath = queryParam(url, 'remotePath')
        if (alias === undefined || remotePath === undefined) {
          writeJson(res, 400, { error: 'alias and remotePath query parameters are required' })
          return
        }
        const tmp = join(staging, `download-${randomBytes(6).toString('hex')}`)
        const request = requestAbort(req, res)
        try {
          const outcome = await engine.download(alias, remotePath, tmp, undefined, request.signal)
          request.signal.throwIfAborted()
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(outcome.bytes),
            'content-disposition': `attachment; filename="${posix.basename(remotePath).replace(/"/g, '')}"`,
            'referrer-policy': 'no-referrer',
          })
          await pipeline(createReadStream(tmp), res, { signal: request.signal })
        } catch (error) {
          if (!res.headersSent && !res.destroyed) {
            writeJson(res, request.signal.aborted ? 499 : 502, request.signal.aborted
              ? { error: 'download aborted by the client', code: 'ABORTED' }
              : safeErrorBody(error))
          } else if (!res.destroyed) {
            res.destroy(toError(error))
          }
        } finally {
          request.dispose()
          await removeStagingFile(tmp).catch(() => undefined)
        }
      },
    },
  ]
}
