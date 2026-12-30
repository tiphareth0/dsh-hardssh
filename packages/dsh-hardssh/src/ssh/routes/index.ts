/**
 * Assembles every /api/dsh-ssh route and the terminal upgrade against one
 * owned set of resources.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  createRouteContext,
  type SshRouteContext,
  type SshRoutesDeps,
  type SshRoutes,
} from './common.ts'
import { hostsRoutes } from './hosts.ts'
import { opsRoutes } from './ops.ts'
import { sftpRoutes } from './sftp.ts'
import { terminalRoutes } from './terminal-ws.ts'
import { tunnelsRoutes } from './tunnels.ts'
import { vaultRoutes } from './vault.ts'

export type { SshRoutes, SshRoutesDeps } from './common.ts'

/**
 * Build every /api/dsh-ssh route (exact paths) plus the terminal upgrade.
 * @param deps - store, engine, staging dir.
 * @returns routes, the upgrade route, and this instance's disposer.
 */
export function makeRoutes(deps: SshRoutesDeps): SshRoutes {
  const staging = deps.stagingDir ?? join(tmpdir(), 'dsh-ssh-uploads')
  const uploadLimitBytes = deps.uploadLimitBytes ?? DEFAULT_MAX_UPLOAD_BYTES
  if (!Number.isSafeInteger(uploadLimitBytes) || uploadLimitBytes < 0) {
    throw new RangeError('uploadLimitBytes must be a non-negative safe integer')
  }
  // The upload route stages request bodies here; it must exist before the
  // first request.
  mkdirSync(staging, { recursive: true })
  const ctx: SshRouteContext = createRouteContext(deps, staging, uploadLimitBytes)
  const terminal = terminalRoutes(ctx)
  const routes = [
    ...hostsRoutes(ctx),
    ...opsRoutes(ctx),
    ...sftpRoutes(ctx),
    ...tunnelsRoutes(ctx),
    ...vaultRoutes(ctx),
  ]
  return { routes, upgrade: terminal.upgrade, dispose: terminal.dispose }
}
