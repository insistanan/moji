/** 可选 MCP 工具源扩展公共出口。 */
export { McpClient, type McpClientOptions } from './client.ts';
export { createMcpToolSourceExtension } from './mcp-extension.ts';
export {
  createMcpHttpTransport,
  createMcpStdioTransport,
  type McpHttpTransportOptions,
  type McpStdioTransportOptions,
} from './transport.ts';
export type {
  McpCallToolResult,
  McpHttpClient,
  McpToolDescriptor,
  McpToolPolicy,
  McpToolSourceExtension,
  McpToolSourceExtensionOptions,
  McpTransport,
} from './types.ts';
