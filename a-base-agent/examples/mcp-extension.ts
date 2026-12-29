/**
 * 可选 MCP 工具源扩展示例：演示如何通过 stdio 或 Streamable HTTP 将外部 MCP Server 挂入 AgentKernel。
 * 安全边界：所有 MCP 工具默认按可写 + 需审批注册，只读与免审批必须由宿主显式按工具名声明。
 */
import {
  createAgentKernel,
  createMcpHttpTransport,
  createMcpStdioTransport,
  createMcpToolSourceExtension,
  type ModelAdapter,
} from '#agent/index.ts';

export async function mountMcpExtensionsExample(adapter: ModelAdapter) {
  // 1. stdio 传输（本地子进程 MCP Server）
  const stdioMcp = createMcpToolSourceExtension({
    serverId: 'local_docs',
    transport: createMcpStdioTransport({
      command: process.execPath,
      args: ['path/to/mcp-server.mjs'],
    }),
    defaultPolicy: {
      visibility: 'deferred',
      readOnly: false,
      requiresApproval: true,
    },
    resolveToolPolicy(tool) {
      if (tool.name.startsWith('read_')) {
        return { readOnly: true, requiresApproval: false, concurrencySafe: true };
      }
      return { readOnly: false, requiresApproval: true };
    },
  });

  // 2. Streamable HTTP 传输（远端 MCP Server，出站 HTTP 由宿主显式注入）
  const remoteMcp = createMcpToolSourceExtension({
    serverId: 'remote_api',
    transport: createMcpHttpTransport({
      url: 'https://mcp.example.internal/mcp',
      httpClient: (url, init) => fetch(url, init),
      headers: { Authorization: 'Bearer <host-managed-token>' },
      openEventStream: true,
    }),
    defaultPolicy: {
      visibility: 'deferred',
      readOnly: false,
      requiresApproval: true,
    },
  });

  const kernel = await createAgentKernel({
    models: [{ key: 'demo', modelId: 'demo', protocol: adapter.protocol, adapter }],
    extensions: [stdioMcp, remoteMcp],
  });

  // 内核同步装配完成后再由宿主显式建立外部 MCP 连接。
  await stdioMcp.connect();
  await remoteMcp.connect();

  return {
    kernel,
    async close() {
      await kernel.close();
    },
  };
}
