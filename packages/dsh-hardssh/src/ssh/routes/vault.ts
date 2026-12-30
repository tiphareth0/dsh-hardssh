/** Credential vault status, unlock, and rekey routes. */

import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SSH_API } from '../protocol.ts'
import { MIN_MASTER_PASSWORD_LENGTH } from '../vault.ts'
import { isLoopbackRequest, writeJson } from '../../host-http.ts'
import { readJsonBody, type SshRouteContext } from './common.ts'

export function vaultRoutes(ctx: SshRouteContext): WebRoute[] {
  const { deps, safeMessage } = ctx
  return [
    {
      kind: 'exact',
      path: SSH_API.vault,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const vault = deps.vault
        if (vault === undefined) {
          writeJson(res, 404, { error: 'credential vault is not enabled' })
          return
        }
        const method = req.method ?? 'GET'
        if (method === 'GET') {
          writeJson(res, 200, { status: vault.status() })
          return
        }
        if (method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const body = await readJsonBody(req)
        const action = typeof body?.action === 'string' ? body.action : ''
        try {
          if (action === 'status') {
            writeJson(res, 200, { status: vault.status() })
            return
          }
          if (action === 'unlock') {
            const password = typeof body?.password === 'string' ? body.password : ''
            if (password.trim().length < MIN_MASTER_PASSWORD_LENGTH) {
              writeJson(res, 400, { error: `vault password must contain at least ${MIN_MASTER_PASSWORD_LENGTH} non-whitespace characters` })
              return
            }
            await vault.unlock(password)
            writeJson(res, 200, { ok: true, status: vault.status() })
            return
          }
          if (action === 'rekey') {
            const password = typeof body?.password === 'string' ? body.password : ''
            if (password.trim().length < MIN_MASTER_PASSWORD_LENGTH) {
              writeJson(res, 400, { error: `vault password must contain at least ${MIN_MASTER_PASSWORD_LENGTH} non-whitespace characters` })
              return
            }
            await vault.rekey(password)
            writeJson(res, 200, { ok: true, status: vault.status() })
            return
          }
          writeJson(res, 400, { error: 'action must be status|unlock|rekey' })
        } catch (error) {
          // Vault errors carry stable codes + retry info.
          const record = error as { code?: unknown; remaining?: unknown; retryAfterMs?: unknown }
          const code = typeof record.code === 'string' ? record.code : undefined
          const status = code === 'VAULT_AUTH' ? 401
            : code === 'VAULT_LOCKOUT' ? 429
              : code === 'VAULT_LOCKED' ? 423
                : code === 'VAULT_PASSWORD_WEAK' ? 400
                  : 500
          writeJson(res, status, {
            error: safeMessage(error),
            code,
            ...(typeof record.remaining === 'number' ? { remaining: record.remaining } : {}),
            ...(typeof record.retryAfterMs === 'number' ? { retryAfterMs: record.retryAfterMs } : {}),
          })
        }
      },
    },
  ]
}
