/**
 * MCP 工具源内核扩展（AgentKernelExtension）：
 * 将单个 MCP Server 的工具映射为底座 ToolDefinition，经 kernel.tools.upsertSource('mcp:<serverId>', ...)
 * 原子注入编目，支持 notifications/tools/list_changed 热刷新与 close() 清理。
 *
 * 安全边界：
 * 只读性（readOnly）与审批策略（requiresApproval）由宿主显式通过 defaultPolicy / resolveToolPolicy 声明，
 * 缺省按最保守值（readOnly: false, requiresApproval: true）处理，绝不盲信 MCP 远端注解。
 */
import type { AgentKernelExtensionContext } from '#agent/application/kernel/kernel-config.ts';
import type { ToolDefinition, ToolSourceDelta } from '#agent/protocol/types.ts';
import { McpClient } from './client.ts';
import { compileMcpToolInputSchema, convertMcpCallResult } from './schema-adapter.ts';
import type {
  McpToolDescriptor,
  McpToolPolicy,
  McpToolSourceExtension,
  McpToolSourceExtensionOptions,
} from './types.ts';

const SERVER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeToolSegment(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

function buildExposedToolName(prefix: string, remoteName: string): string {
  const combined = sanitizeToolSegment(`${prefix}${remoteName}`);
  if (!combined) {
    throw new Error(`MCP 工具名 "${remoteName}" 清洗后为空`);
  }
  return combined;
}

/** 创建可挂载到 createAgentKernel({ extensions: [...] }) 的 MCP 工具源扩展。 */
export function createMcpToolSourceExtension<TState = unknown>(
  options: McpToolSourceExtensionOptions
): McpToolSourceExtension<TState> {
  const serverId = options.serverId.trim();
  if (!SERVER_ID_RE.test(serverId)) {
    throw new Error('MCP serverId 须为 1~64 位字母、数字、下划线或短横线');
  }
  const sourceId = `mcp:${serverId}`;
  const prefix = options.toolNamePrefix ?? `${serverId}_`;

  const client = new McpClient({
    transport: options.transport,
    clientInfo: options.clientInfo,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  let extCtx: AgentKernelExtensionContext<TState> | null = null;
  let remoteTools: McpToolDescriptor[] = [];
  let unsubscribeListChanged: (() => void) | null = null;
  let activeRefresh: Promise<ToolSourceDelta> | null = null;
  let refreshQueued = false;
  let closing = false;

  const mapToolsToDefinitions = (descriptors: McpToolDescriptor[]): ToolDefinition<any, TState>[] => {
    const definitions: ToolDefinition<any, TState>[] = [];
    const seenNames = new Set<string>();

    for (const remote of descriptors) {
      const policyOverride = options.resolveToolPolicy ? options.resolveToolPolicy(remote) : undefined;
      if (policyOverride === null || policyOverride === false) {
        continue;
      }

      const policy: McpToolPolicy = {
        ...options.defaultPolicy,
        ...policyOverride,
      };
      const exposedName = buildExposedToolName(prefix, remote.name);
      if (seenNames.has(exposedName)) {
        throw new Error(`MCP 服务 "${serverId}" 映射后存在重复工具名 "${exposedName}"`);
      }
      seenNames.add(exposedName);

      definitions.push(createDefinition(remote, exposedName, policy));
    }
    return definitions;
  };

  function createDefinition(
    remote: McpToolDescriptor,
    exposedName: string,
    policy: McpToolPolicy
  ): ToolDefinition<any, TState> {
    const inputSchema = compileMcpToolInputSchema(remote.name, remote.inputSchema);
    const readOnly = policy.readOnly ?? false;
    const requiresApproval = policy.requiresApproval ?? true;

    return {
      name: exposedName,
      description: remote.description?.trim() || `MCP tool ${remote.name} (${serverId})`,
      inputSchema,
      readOnly,
      concurrencySafe: policy.concurrencySafe ?? false,
      requiresApproval,
      allowSessionAutoApprove: policy.allowSessionAutoApprove ?? true,
      ...(policy.timeoutMs !== undefined ? { timeoutMs: policy.timeoutMs } : {}),
      ...(policy.maxTimeoutMs !== undefined ? { maxTimeoutMs: policy.maxTimeoutMs } : {}),
      ...(policy.maxOutputChars !== undefined ? { maxOutputChars: policy.maxOutputChars } : {}),
      catalog: {
        ...policy.catalog,
        visibility: policy.visibility ?? 'deferred',
      },
      execute: async (input, ctx) => {
        const result = await client.callTool(remote.name, input as Record<string, unknown>, ctx.signal);
        return convertMcpCallResult(result);
      },
    };
  }

  const runRefresh = async (signal?: AbortSignal): Promise<ToolSourceDelta> => {
    if (!extCtx) {
      throw new Error(`MCP extension "${sourceId}" must be attached via createAgentKernel before connect/refresh`);
    }
    const fetched = await client.listTools(signal);
    const definitions = mapToolsToDefinitions(fetched);
    if (closing) {
      throw new Error(`MCP extension "${sourceId}" is closing`);
    }
    const delta = extCtx.tools.upsertSource(sourceId, definitions, {
      metadata: {
        protocol: 'mcp',
        serverId,
        serverInfo: client.getServerInfo(),
        remoteToolCount: fetched.length,
      },
    });
    remoteTools = fetched.map((item) => ({ ...item }));
    return delta;
  };

  const refresh = async (signal?: AbortSignal): Promise<ToolSourceDelta> => {
    if (closing) {
      throw new Error(`MCP extension "${sourceId}" is closing`);
    }
    if (activeRefresh) {
      refreshQueued = true;
      return activeRefresh;
    }
    // 只由一个调用者拉取；期间的多次变更通知合并成下一次拉取。
    activeRefresh = (async () => {
      let delta: ToolSourceDelta;
      do {
        refreshQueued = false;
        delta = await runRefresh(signal);
      } while (refreshQueued && !closing);
      return delta;
    })();
    try {
      return await activeRefresh;
    } finally {
      activeRefresh = null;
    }
  };

  return {
    id: sourceId,
    sourceId,

    setup(ctx) {
      extCtx = ctx;
    },

    async connect(signal) {
      if (!extCtx) {
        throw new Error(`MCP extension "${sourceId}" must be registered in createAgentKernel({ extensions }) first`);
      }
      closing = false;
      await client.connect(signal);
      unsubscribeListChanged?.();
      unsubscribeListChanged = client.onToolsListChanged(() => {
        if (closing) {
          return;
        }
        void refresh().catch((err) => {
          if (closing) {
            return;
          }
          if (options.onRefreshError) {
            options.onRefreshError(err instanceof Error ? err : new Error(String(err)));
          } else {
            console.error(`[${sourceId}] 工具刷新失败`, err);
          }
        });
      });
      return refresh(signal);
    },

    refresh,

    listRemoteTools() {
      return remoteTools.map((item) => ({ ...item }));
    },

    isConnected() {
      return client.isConnected();
    },

    async close() {
      closing = true;
      unsubscribeListChanged?.();
      unsubscribeListChanged = null;
      remoteTools = [];
      try {
        extCtx?.tools.removeSource(sourceId);
      } finally {
        await client.close();
      }
    },
  };
}
