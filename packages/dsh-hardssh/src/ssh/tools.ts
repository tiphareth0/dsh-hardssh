/**
 * Agent tools: the DSH-native counterpart of ssh-skill's CLI. Every tool
 * talks to the same engine the web UI uses, so a host configured in the GUI
 * is immediately operable by any agent, and vice versa.
 *
 * Result contract (P1-20): every tool resolves to an envelope — `ok` is a
 * required discriminator, business fields appear only on success, and a
 * single `error` string carries failures. Business errors never reject;
 * parameter and engine errors never masquerade as fake payloads. The output
 * schema mirrors this: `ok` required, payload fields optional.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SshEngine } from './engine.ts'
import { secureLocalTransferPath } from './local-transfer-policy.ts'
import type { ClusterResult, ExecResult, SshHostSummary, TunnelInfo } from './protocol.ts'

/**
 * Uniform tool result: `{ ok: true, ...payload }` or `{ ok: false, error }`.
 * Business fields only appear on success — no zero-value placeholders.
 */
export type ToolEnvelope<T extends object> =
  | ({ ok: true } & T)
  | { ok: false; error: string }

/** Run one tool operation and fold every thrown error into a failure envelope.
 *
 *  The message passes the engine's leak guard before it reaches the model: a
 *  rejected connect/resolve can embed a credential, and this envelope is the
 *  one place every tool's failure text is produced. */
async function captureToolResult<T extends object>(
  engine: Pick<SshEngine, 'redact'>,
  operation: () => T | Promise<T>,
): Promise<ToolEnvelope<T>> {
  try {
    const value = await operation()
    return { ok: true, ...value }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // Tolerate engine doubles that predate the redactor (tests inject minimal
    // fakes); the production engine always provides it.
    return { ok: false, error: typeof engine.redact === 'function' ? engine.redact(message) : message }
  }
}

/** One text content block (the only render shape these tools emit). */
function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/** First line shared by every failure render. */
function failure(name: string, error: string): ContentBlock[] {
  return text(`${name} failed: ${error}`)
}

/** Host table render shared by list surfaces. */
function renderHosts(hosts: SshHostSummary[]): string {
  if (hosts.length === 0) return 'no hosts configured'
  const rows = hosts.map(host => [
    host.alias,
    host.host,
    String(host.port),
    host.user,
    host.auth,
    host.environment ?? '-',
    (host.tags.length > 0 ? host.tags.join(',') : '-'),
    host.description ?? '',
  ].join(' | '))
  return ['alias | host | port | user | auth | environment | tags | description', '--- | --- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

/** Render one exec result (mirrors the bash-tool exit-code convention). */
function renderExec(result: ExecResult): string {
  const marker = result.timedOut
    ? '[timed out]'
    : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}

/** Render cluster outcomes compactly. */
function renderCluster(results: ClusterResult[]): string {
  if (results.length === 0) return 'no hosts matched'
  return results.map(result => {
    const status = result.ok ? 'ok' : result.timedOut === true ? 'timed out' : 'failed'
    const tail = result.error !== undefined ? ' (' + result.error + ')' : ''
    return `${result.alias}: ${status} [exit code: ${result.exitCode ?? 'null'}]${tail}`
  }).join('\n')
}

/** One tunnel line. */
function renderTunnel(tunnel: TunnelInfo): string {
  return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`
}

/** The host-list tool. */
export function sshListTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_list',
    description: 'List configured SSH hosts (alias, host, user, auth, environment, tags, description). Use ssh_exec etc. with the alias. ' +
      'Triggers: SSH, remote server, server IP/hostname, connect/login, check server/status, deploy, upload/download, jump host, tunnel, port forward.',
    parameters: {
      query: { type: 'string', description: 'Optional fuzzy match against alias, description, host, and tags.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          hosts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                host: { type: 'string', required: true },
                port: { type: 'integer', required: true },
                user: { type: 'string', required: true },
                auth: { type: 'string', enum: ['key', 'password'], required: true },
                keyReady: { type: 'boolean', required: true },
                proxyJump: { type: 'array', items: { type: 'string' }, required: true },
                description: { type: 'string' },
                environment: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' }, required: true },
                location: { type: 'string' },
                // 0.2.7 added the per-host guard to the stored record and
                // `summarize()` forwards it; the output schema must declare it.
                // DSH validates with additionalProperties:false, and every nested
                // object needs its own explicit additionalProperties.
                commandPolicy: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    deny: { type: 'array', items: { type: 'string' }, required: true },
                    denyCommands: { type: 'array', items: { type: 'string' } },
                    allowCommands: { type: 'array', items: { type: 'string' } },
                    hint: { type: 'string' },
                  },
                },
                createdAt: { type: 'integer', required: true },
                updatedAt: { type: 'integer', required: true },
              },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_list', value.error ?? 'unknown error')
        return text(renderHosts(value.hosts ?? []))
      },
    },
    async execute(args) {
      return captureToolResult(engine, () => ({ hosts: engine.list(args.query) }))
    },
  })
}

/** The command-execution tool. */
export function sshExecTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_exec',
    description: 'Execute a command on a configured SSH host by alias. Prefer combining independent read-only queries into one command. ' +
      'Triggers: run command on server, deploy, check server/status, service control, view logs, any remote operation.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      command: { type: 'string', required: true, description: 'The shell command to run remotely.' },
      timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 60000). Enforced on the server as well (coreutils timeout), so a timed-out command is stopped instead of left running.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          success: { type: 'boolean' },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          timedOut: { type: 'boolean' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          durationMs: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_exec', value.error ?? 'unknown error')
        return text(renderExec(value as ExecResult))
      },
    },
    async execute(args, exec) {
      return captureToolResult(engine, () => engine.exec(args.alias, args.command, {
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        signal: exec.signal,
      }))
    },
  })
}

/** The upload tool. */
export function sshUploadTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_upload',
    description: 'Upload a local file from the invoking session workspace to a configured SSH host. Local paths outside that workspace are rejected. ' +
      'Triggers: upload file to server, deploy artifact, copy config to server.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      localPath: { type: 'string', required: true, description: 'Absolute source path inside the invoking session workspace.' },
      remotePath: { type: 'string', required: true, description: 'Destination path on the remote host (parent dirs are created).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          transferredBytes: { type: 'integer' },
          files: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_upload', value.error ?? 'unknown error')
        return text(`uploaded ${value.files ?? 1} file(s), ${value.transferredBytes ?? 0} bytes`)
      },
    },
    async execute(args, exec) {
      return captureToolResult(engine, async () => {
        const source = secureLocalTransferPath(exec, args.localPath, 'upload-source')
        const outcome = await engine.upload(args.alias, source, args.remotePath, false, undefined, exec.signal)
        return { transferredBytes: outcome.bytes, files: outcome.files }
      })
    },
  })
}

/** The download tool. */
export function sshDownloadTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_download',
    description: 'Download a remote FILE into the invoking session workspace. Local paths outside that workspace are rejected; directory download is unsupported. ' +
      'Triggers: download file from server, fetch remote log/artifact.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      remotePath: { type: 'string', required: true, description: 'Remote file path.' },
      localPath: { type: 'string', required: true, description: 'Absolute destination path inside the invoking session workspace.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          bytes: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_download', value.error ?? 'unknown error')
        return text(`downloaded ${value.bytes ?? 0} bytes`)
      },
    },
    async execute(args, exec) {
      return captureToolResult(engine, async () => {
        const destination = secureLocalTransferPath(exec, args.localPath, 'download-destination')
        const outcome = await engine.download(args.alias, args.remotePath, destination, undefined, exec.signal)
        return { bytes: outcome.bytes }
      })
    },
  })
}

/** The tunnel tool. */
export function sshTunnelTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_tunnel',
    description: 'Manage local port-forward tunnels to a configured SSH host. Start a tunnel to reach a remote internal service (database, web UI, API) through 127.0.0.1 on this machine. ' +
      'Triggers: tunnel, port forward, connect database, access internal service.',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'list', 'stop', 'stop-all'], description: 'start / list / stop / stop-all.' },
      alias: { type: 'string', description: 'Host alias (required for start, optional for stop-all).' },
      remotePort: { type: 'integer', description: 'Port on the remote side (required for start).' },
      remoteHost: { type: 'string', description: 'Remote host to forward to (default 127.0.0.1 — the server itself).' },
      localPort: { type: 'integer', description: 'Local listening port (default: auto-assigned).' },
      tunnelId: { type: 'string', description: 'Tunnel id (required for stop).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          tunnel: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              alias: { type: 'string', required: true },
              localPort: { type: 'integer', required: true },
              remoteHost: { type: 'string', required: true },
              remotePort: { type: 'integer', required: true },
              state: { type: 'string', enum: ['forwarding', 'connecting', 'failed'], required: true },
              error: { type: 'string' },
              startedAt: { type: 'integer', required: true },
            },
          },
          tunnels: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                alias: { type: 'string', required: true },
                localPort: { type: 'integer', required: true },
                remoteHost: { type: 'string', required: true },
                remotePort: { type: 'integer', required: true },
                state: { type: 'string', enum: ['forwarding', 'connecting', 'failed'], required: true },
                error: { type: 'string' },
                startedAt: { type: 'integer', required: true },
              },
            },
          },
          stopped: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_tunnel', value.error ?? 'unknown error')
        if (value.tunnel !== undefined) {
          if (value.tunnel.state === 'failed') return text(`tunnel failed: ${value.tunnel.error ?? 'unknown error'}`)
          return text(`tunnel started: ${renderTunnel(value.tunnel)}`)
        }
        if (value.tunnels !== undefined) return text(value.tunnels.length === 0 ? 'no active tunnels' : value.tunnels.map(renderTunnel).join('\n'))
        return text(`stopped ${value.stopped ?? 0} tunnel(s)`)
      },
    },
    async execute(args) {
      if (args.action === 'list') {
        return captureToolResult(engine, () => ({ tunnels: engine.listTunnels() }))
      }
      if (args.action === 'start') {
        const alias = args.alias
        const remotePort = args.remotePort
        if (alias === undefined || remotePort === undefined) {
          return { ok: false, error: 'alias and remotePort are required for start' }
        }
        return captureToolResult(engine, async () => ({
          tunnel: await engine.startTunnel(alias, {
            remotePort,
            remoteHost: args.remoteHost,
            localPort: args.localPort,
          }),
        }))
      }
      if (args.action === 'stop') {
        const tunnelId = args.tunnelId
        if (tunnelId === undefined) {
          return { ok: false, error: 'tunnelId is required for stop' }
        }
        return captureToolResult(engine, () => {
          const stopped = engine.stopTunnel(tunnelId)
          if (!stopped) throw new Error(`tunnel '${tunnelId}' not found`)
          return { stopped: 1 }
        })
      }
      if (args.action === 'stop-all') {
        return captureToolResult(engine, () => ({ stopped: engine.stopAllTunnels(args.alias) }))
      }
      return { ok: false, error: `unknown action '${String(args.action)}'` }
    },
  })
}

/** The cluster tool. */
export function sshClusterTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_cluster',
    description: 'Run one command concurrently across many SSH hosts (all hosts, or filtered by aliases / environment / tags). ' +
      'Triggers: run on all servers, batch operation, production servers, cluster command.',
    parameters: {
      command: { type: 'string', required: true, description: 'The shell command to run on every matched host.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Explicit alias list; when absent every configured host matches.' },
      environment: { type: 'string', description: 'Only hosts with this environment label.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Only hosts carrying ALL these tags.' },
      timeoutMs: { type: 'integer', description: 'Per-host timeout in milliseconds.' },
      maxWorkers: { type: 'integer', description: 'Concurrency cap (default 8).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                timedOut: { type: 'boolean' },
                stdout: { type: 'string' },
                stderr: { type: 'string' },
                durationMs: { type: 'integer' },
                error: { type: 'string' },
                // Typed per-host failure detail (B-14): additive optional
                // fields, so an agent can retry by machine code instead of
                // parsing a message. Never carries a credential value.
                code: { type: 'string', enum: ['NEEDS_PASSWORD', 'HOST_KEY_UNKNOWN', 'HOST_KEY_MISMATCH', 'ALIAS_NOT_FOUND', 'ABORTED', 'TIMEOUT', 'ERROR'] },
                secret: { type: 'string', enum: ['password', 'passphrase'] },
                hostKeyFingerprint: { type: 'string' },
                expected: { type: 'string' },
                actual: { type: 'string' },
              },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (!value.ok) return failure('ssh_cluster', value.error ?? 'unknown error')
        return text(renderCluster(value.results ?? []))
      },
    },
    async execute(args, exec) {
      // The engine returns a bare array; the envelope (and this tool's own
      // output schema) requires a `results` field. Spreading the array
      // produced numeric keys instead, so the payload was unusable.
      return captureToolResult(engine, async () => ({ results: await engine.cluster({ ...args, signal: exec.signal }) }))
    },
  })
}
