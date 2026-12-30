/** Operation routes: test, exec, cluster, and remote directory listing. */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SSH_API } from '../protocol.ts'
import { NeedsPasswordError } from '../engine.ts'
import { queryParam, writeJson } from '../../host-http.ts'
import { readJsonBody, requestAbort, type SshRouteContext } from './common.ts'

export function opsRoutes(ctx: SshRouteContext): WebRoute[] {
  const { engine, safeErrorBody } = ctx
  return [
    {
      kind: 'exact',
      path: SSH_API.test,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        const request = requestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          const alias = typeof body?.alias === 'string' ? body.alias : ''
          if (alias === '') {
            writeJson(res, 400, { error: 'alias is required' })
            return
          }
          writeJson(res, 200, { result: await engine.test(alias, request.signal) })
        } catch (error) {
          if (error instanceof NeedsPasswordError) {
            // /test is a diagnostic the GUI polls, so a missing credential is
            // reported as a result the user can act on.
            writeJson(res, 200, { result: { ok: false, ...safeErrorBody(error) } })
            return
          }
          writeJson(res, 500, safeErrorBody(error))
        } finally {
          request.dispose()
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.exec,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        const request = requestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          const alias = typeof body?.alias === 'string' ? body.alias : ''
          const command = typeof body?.command === 'string' ? body.command : ''
          if (alias === '' || command === '') {
            writeJson(res, 400, { error: 'alias and command are required' })
            return
          }
          const timeoutMs = typeof body?.timeoutMs === 'number' ? body.timeoutMs : undefined
          writeJson(res, 200, { result: await engine.exec(alias, command, { timeoutMs, signal: request.signal }) })
        } catch (error) {
          writeJson(res, 500, safeErrorBody(error))
        } finally {
          request.dispose()
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.cluster,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        const request = requestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          const command = typeof body?.command === 'string' ? body.command : ''
          if (command === '') {
            writeJson(res, 400, { error: 'command is required' })
            return
          }
          const aliases = Array.isArray(body?.aliases) ? body.aliases.filter((x): x is string => typeof x === 'string') : undefined
          const tags = Array.isArray(body?.tags) ? body.tags.filter((x): x is string => typeof x === 'string') : undefined
          const environment = typeof body?.environment === 'string' ? body.environment : undefined
          const timeoutMs = typeof body?.timeoutMs === 'number' ? body.timeoutMs : undefined
          const maxWorkers = typeof body?.maxWorkers === 'number' ? body.maxWorkers : undefined
          writeJson(res, 200, { results: await engine.cluster({ command, aliases, environment, tags, timeoutMs, maxWorkers, signal: request.signal }) })
        } catch (error) {
          writeJson(res, 500, safeErrorBody(error))
        } finally {
          request.dispose()
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.ls,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'GET')) return
        const request = requestAbort(req, res)
        try {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const alias = queryParam(url, 'alias')
          const requested = queryParam(url, 'path') ?? '/'
          if (alias === undefined || alias === '') {
            writeJson(res, 400, { error: 'alias query parameter is required' })
            return
          }
          // SFTP paths are POSIX absolute paths: reject NUL, backslashes and relative forms.
          if (requested.includes('\0') || requested.includes('\\') || !requested.startsWith('/')) {
            writeJson(res, 400, { error: `path must be an absolute POSIX path (got '${requested}')` })
            return
          }
          writeJson(res, 200, { entries: await engine.ls(alias, requested, request.signal) })
        } catch (error) {
          writeJson(res, 500, safeErrorBody(error))
        } finally {
          request.dispose()
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.refreshEnv,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        const request = requestAbort(req, res)
        try {
          const body = await readJsonBody(req)
          const alias = typeof body?.alias === 'string' ? body.alias.trim() : ''
          if (alias === '') {
            writeJson(res, 400, { error: 'alias is required' })
            return
          }
          const env = await engine.refreshRemoteEnvironment(alias)
          writeJson(res, 200, { ok: true, alias, count: env.size })
        } catch (error) {
          writeJson(res, 500, safeErrorBody(error))
        } finally {
          request.dispose()
        }
      },
    },
  ]
}
