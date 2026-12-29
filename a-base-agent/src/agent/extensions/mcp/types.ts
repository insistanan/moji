/**
 * 可选 MCP（Model Context Protocol）工具源扩展的协议与配置类型。
 * 位于 extensions/ 层，核心运行时不依赖本模块（遵守 check-boundaries 规则 6 与 10）。
 */
import type { AgentKernelExtension } from '#agent/application/kernel/kernel-config.ts';
import type { ToolCatalogMeta, ToolSourceDelta, ToolVisibility } from '#agent/protocol/types.ts';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** MCP tools/list 返回的工具声明。 */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** MCP 远端建议注解；仅作宿主参考，底座绝不据此自动免除审批。 */
  annotations?: Record<string, unknown>;
}

export type McpContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | {
      type: 'resource';
      resource: { uri: string; mimeType?: string; text?: string; blob?: string };
    }
  | { type: string; [key: string]: unknown };

export interface McpCallToolResult {
  content: McpContentPart[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpServerInfo {
  name: string;
  version?: string;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: McpServerInfo;
}

/** 底层 MCP JSON-RPC 传输抽象（stdio / Streamable HTTP / 自定义传输）。 */
export interface McpTransport {
  onMessage?: (message: JsonRpcMessage) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
  start(): Promise<void>;
  send(message: JsonRpcRequest | JsonRpcNotification, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

/**
 * 宿主注入的 HTTP 请求执行器（兼容标准 globalThis.fetch）。
 * 由宿主传入而非底座直连，确保出站代理、鉴权与 SSRF 防护完全受控（边界规则 10）。
 */
export type McpHttpClient = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
}>;

/** 宿主为单个 MCP 工具显式声明的安全与编目策略。 */
export interface McpToolPolicy {
  /** 是否为只读工具；默认 false（保守安全）。 */
  readOnly?: boolean;
  /** 是否需要人工审批；默认 true（绝不盲信 MCP 远端注解）。 */
  requiresApproval?: boolean;
  /** 是否允许同批并发（需同时 readOnly 且免审批才生效）；默认 false。 */
  concurrencySafe?: boolean;
  /** 是否允许记入会话白名单；默认 true。 */
  allowSessionAutoApprove?: boolean;
  /** 工具在编目中的暴露方式；默认 'deferred'。 */
  visibility?: ToolVisibility;
  /** 附加编目元数据（tags、triggers、whenToUse 等）。 */
  catalog?: Omit<ToolCatalogMeta, 'visibility'>;
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
}

export interface McpToolSourceExtensionOptions {
  /** 唯一服务标识；对应工具来源 `mcp:<serverId>`。 */
  serverId: string;
  /** 已构造的 MCP 传输实例（可用 createMcpStdioTransport 或 createMcpHttpTransport 创建）。 */
  transport: McpTransport;
  /** 暴露给模型的工具名前缀，默认 `${serverId}_`；传 `''` 表示不加前缀。 */
  toolNamePrefix?: string;
  /** 客户端标识信息，用于 initialize 握手。 */
  clientInfo?: { name: string; version: string };
  /** 单次控制请求（initialize / tools/list）超时毫秒数，默认 30_000。 */
  requestTimeoutMs?: number;
  /** 默认工具策略（缺省按最保守策略：readOnly=false, requiresApproval=true, visibility='deferred'）。 */
  defaultPolicy?: McpToolPolicy;
  /** 按远端工具动态覆盖策略；返回 null/false 可过滤掉不暴露给模型的工具。 */
  resolveToolPolicy?: (tool: McpToolDescriptor) => McpToolPolicy | null | false;
  /** 服务端主动推送 tools/list_changed 导致后台热刷新出错时的通知回调。 */
  onRefreshError?: (error: Error) => void;
}

/** 带有连接与刷新控制柄的 MCP 工具源扩展。 */
export interface McpToolSourceExtension<TState = unknown> extends AgentKernelExtension<TState> {
  readonly sourceId: string;
  /** 建立 MCP 会话握手并首次拉取注册工具；须在 createAgentKernel 之后调用。 */
  connect(signal?: AbortSignal): Promise<ToolSourceDelta>;
  /** 主动重新拉取远端工具清单并原子热更新目录。 */
  refresh(signal?: AbortSignal): Promise<ToolSourceDelta>;
  /** 返回最近一次成功同步的远端 MCP 工具描述副本。 */
  listRemoteTools(): McpToolDescriptor[];
  /** 是否已连接。 */
  isConnected(): boolean;
  /** 移除工具源并关闭底层传输。 */
  close(): Promise<void>;
}
