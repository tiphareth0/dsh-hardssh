/**
 * HTTP / SSE / StreamableHTTP MCP helper over SSH port forwarding (M3.6).
 *
 * Exposes a remote HTTP MCP server listening on a remote port as a loopback
 * URL via `target.network.forwardPort()`, automatically normalizing the
 * endpoint path and returning a clean disposer.
 *
 * @module dsh-hardssh/mcp-bridge/http
 */
import type { ForwardedPortHandle, ForwardPortOptions, WorkspaceTarget } from '../runtime/types.ts'

export interface RemoteHttpMcpOptions extends ForwardPortOptions {
  /** Remote HTTP endpoint path (e.g. '/mcp' or '/sse'); defaults to '/mcp'. */
  path?: string
}

export interface ExposedHttpMcpHandle extends ForwardedPortHandle {
  /** Full local HTTP endpoint URL including the normalized path (e.g. http://127.0.0.1:43210/mcp). */
  readonly endpointUrl: string
  readonly path: string
}

function normalizeHttpPath(path: string | undefined): string {
  if (path === undefined || path === '') return '/mcp'
  return path.startsWith('/') ? path : `/${path}`
}

/**
 * Forward a remote HTTP/SSE/StreamableHTTP MCP server to a local loopback URL.
 * Calling `dispose()` decrements the underlying tunnel reference count.
 */
export async function exposeRemoteHttpMcp(
  target: Pick<WorkspaceTarget, 'network'>,
  remotePort: number,
  options: RemoteHttpMcpOptions = {},
): Promise<ExposedHttpMcpHandle> {
  const { path: rawPath, ...forwardOptions } = options
  const normalizedPath = normalizeHttpPath(rawPath)
  const forwarded = await target.network.forwardPort(remotePort, forwardOptions)
  return {
    get localHost() { return forwarded.localHost },
    get localPort() { return forwarded.localPort },
    get url() { return forwarded.url },
    get endpointUrl() { return `${forwarded.url}${normalizedPath}` },
    path: normalizedPath,
    dispose: () => forwarded.dispose(),
  }
}
