/**
 * 远程宿主注册、工具调用帧与结果提交。执行函数留在宿主进程，这里只描述可跨进程传输的声明。
 */
import type { ToolExecutionOutput } from './tools.ts';

/** 跨语言宿主提交的工具声明；执行函数留在宿主进程，不上传代码或回调地址。 */
export interface RemoteToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  concurrencySafe?: boolean;
  requiresApproval: boolean;
  allowSessionAutoApprove?: boolean;
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
  category?: string;
  tags?: string[];
}

export interface RegisterToolHostRequest {
  hostId: string;
  /** 宿主在首次请求前生成并保存的 256 位随机密钥（64 位小写十六进制），用于安全重试注册。 */
  registrationKey: string;
  tools: RemoteToolDefinition[];
}

/** token 在首次或幂等注册响应中返回；只授权对应宿主的工具通道，不进入会话或事件。 */
export interface RegisteredToolHost {
  hostId: string;
  token: string;
  tools: string[];
}

export interface RemoteToolCall {
  callId: string;
  hostId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  status: 'queued' | 'claimed';
}

export interface RemoteToolCallIdentity {
  runId: string;
  toolCallId: string;
}

export interface RemoteToolResultSubmission extends RemoteToolCallIdentity {
  output: ToolExecutionOutput;
}

/** 重连先给出所有未结算调用。已领取的调用不会自动重新领取或重执行。 */
export type RemoteToolHostFrame =
  | { type: 'host_snapshot'; hostId: string; calls: RemoteToolCall[] }
  | { type: 'tool_requested'; call: RemoteToolCall }
  | { type: 'tool_cancelled'; call: RemoteToolCall };
