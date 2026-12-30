/** Host CRUD, ssh-config import, known-hosts, session secrets, health, and connections routes. */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SSH_API, type HostPayload } from '../protocol.ts'
import { isLoopbackRequest, queryParam, writeJson } from '../../host-http.ts'
import { readJsonBody, type SshRouteContext } from './common.ts'

export function hostsRoutes(ctx: SshRouteContext): WebRoute[] {
  const { deps, store, engine, safeMessage } = ctx
  return [
    // ------------------------------------------------------------ hosts
    {
      kind: 'exact',
      path: SSH_API.hosts,
      handler: async (req, res) => {
        // One handler per path; dispatch by HTTP method here.
        const method = req.method ?? 'GET'
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (method === 'GET') {
          writeJson(res, 200, { hosts: engine.list(queryParam(url, 'query')) })
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          if (body === undefined) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          try {
            const entry = await store.create(body as unknown as HostPayload)
            deps.onHostInvalidated?.(entry.alias)
            writeJson(res, 201, { host: store.summarize(entry) })
          } catch (error) {
            writeJson(res, 400, { error: safeMessage(error) })
          }
          return
        }
        if (method !== 'PATCH' && method !== 'DELETE') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const alias = queryParam(url, 'alias')
        if (alias === undefined || alias === '') {
          writeJson(res, 400, { error: 'alias query parameter is required' })
          return
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          if (body === undefined) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          try {
            const entry = await store.update(alias, body as unknown as Partial<HostPayload>)
            // Persist first; a failure must leave existing connections untouched.
            engine.invalidate(alias, { includeDependents: true, mode: 'drain' })
            deps.onHostInvalidated?.(alias)
            writeJson(res, 200, { host: store.summarize(entry) })
          } catch (error) {
            writeJson(res, 400, { error: safeMessage(error) })
          }
          return
        }
        if (method === 'DELETE') {
          // Reference guard: a host still backing SSH-bound workspaces must not
          // be deleted. Fail closed when the workspace runtime is unavailable.
          if (deps.ledger !== undefined) {
            let referenced: import('../../protocol.ts').SshWorkspaceRecord[]
            try {
              referenced = (await deps.ledger.list()).filter(record => record.alias === alias)
            } catch (error) {
              writeJson(res, 409, {
                error: `cannot verify references for alias '${alias}' because the workspace runtime is unavailable: ${safeMessage(error)}`,
                code: 'HOST_IN_USE_GUARD_UNAVAILABLE',
              })
              return
            }
            if (referenced.length > 0) {
              writeJson(res, 409, {
                error: `alias '${alias}' is still referenced by ${referenced.length} SSH workspace(s) (${referenced.map(r => r.title).join('、')}) — delete those workspaces first`,
                code: 'HOST_IN_USE',
                workspaces: referenced.map(record => ({ id: record.id, title: record.title })),
              })
              return
            }
          }
          try {
            await store.delete(alias)
            engine.stopAllTunnels(alias)
            engine.invalidate(alias, { mode: 'force' })
            deps.onHostInvalidated?.(alias)
            writeJson(res, 200, { ok: true })
          } catch (error) {
            writeJson(res, 400, { error: safeMessage(error) })
          }
          return
        }
        writeJson(res, 405, { error: `method not allowed: ${method}` })
      },
    },
    {
      kind: 'exact',
      path: SSH_API.importSshConfig,
      handler: async (req, res) => {
        if (!ctx.guard(req, res, 'POST')) return
        try {
          const result = await store.importFromSshConfig()
          writeJson(res, 200, { result })
        } catch (error) {
          writeJson(res, 500, { error: safeMessage(error) })
        }
      },
    },
    // -------------------------------------------------------- known-hosts
    {
      kind: 'exact',
      path: SSH_API.knownHosts,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://localhost')
        const knownHosts = deps.knownHosts
        if (knownHosts === undefined) {
          writeJson(res, 404, { error: 'host-key trust store is not enabled' })
          return
        }
        if (method === 'GET') {
          const alias = queryParam(url, 'alias')
          const records = knownHosts.list()
            .filter(record => alias === undefined || alias === '' || record.alias === alias)
            .map(record => ({
              alias: record.alias,
              host: record.host,
              port: record.port,
              keyType: record.keyType,
              fingerprint: record.fingerprint,
              status: record.status,
              firstSeenAt: record.firstSeenAt,
              confirmedAt: record.confirmedAt,
            } satisfies import('../protocol.ts').KnownHostView))
          writeJson(res, 200, { records })
          return
        }
        if (method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const body = await readJsonBody(req)
        const alias = typeof body?.alias === 'string' ? body.alias : ''
        const action = typeof body?.action === 'string' ? body.action : ''
        const expectedFingerprint = typeof body?.fingerprintSha256 === 'string' ? body.fingerprintSha256 : ''
        if (alias === '' || (action !== 'trust' && action !== 'forget')) {
          writeJson(res, 400, { error: 'alias and action (trust|forget) are required' })
          return
        }
        try {
          if (action === 'trust') {
            const entry = store.find(alias)
            knownHosts.trust(alias, expectedFingerprint, entry === undefined ? undefined : { host: entry.host, port: entry.port })
          } else knownHosts.forget(alias)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          writeJson(res, 400, { error: safeMessage(error) })
        }
      },
    },
    // --------------------------------------------------- session-secret
    {
      kind: 'exact',
      path: SSH_API.sessionSecret,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? '') !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const body = await readJsonBody(req)
        const alias = typeof body?.alias === 'string' ? body.alias : ''
        const password = typeof body?.password === 'string' ? body.password : undefined
        const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : undefined
        if (alias === '' || (password === undefined && passphrase === undefined)) {
          writeJson(res, 400, { error: 'alias and password|passphrase are required' })
          return
        }
        engine.setSessionPassword(alias, { password, passphrase })
        writeJson(res, 200, { ok: true })
      },
    },
    // -------------------------------------------------------- health
    {
      kind: 'exact',
      path: SSH_API.health,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? '') !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        writeJson(res, 200, { health: deps.health?.snapshot() })
      },
    },
    // --------------------------------------------------- connections
    {
      kind: 'exact',
      path: SSH_API.connections,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? '') !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        writeJson(res, 200, { connected: engine.connectedAliases() })
      },
    },
  ]
}
