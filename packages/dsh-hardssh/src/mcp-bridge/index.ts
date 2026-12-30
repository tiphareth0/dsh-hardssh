/**
 * MCP-over-SSH bridge: in-process stdio transport and the authenticated
 * loopback host endpoint used by the `dsh-hardssh-mcp-bridge` CLI.
 *
 * @module dsh-hardssh/mcp-bridge
 */
export { createSshStdioTransport } from './transport.ts'
export type {
  McpTransportLike,
  SshStdioTransportOptions,
} from './transport.ts'

export {
  McpBridgeServer,
  buildRemoteMcpCommand,
  defaultMcpBridgeDescriptorPath,
  parseMcpBridgeRequest,
  startMcpBridgeServer,
} from './server.ts'
export type {
  McpBridgeEngine,
  McpBridgeOpenRequest,
  McpBridgeServerOptions,
  McpBridgeSession,
} from './server.ts'
