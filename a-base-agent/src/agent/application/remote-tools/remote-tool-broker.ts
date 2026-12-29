import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  RegisterToolHostRequest,
  RegisteredToolHost,
  RemoteToolCall,
  RemoteToolCallIdentity,
  RemoteToolDefinition,
  RemoteToolHostFrame,
  RemoteToolResultSubmission,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
} from '#agent/protocol/types.ts';
import type { CatalogRegistry } from '#agent/governance/catalog/registry.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import {
  compileRemoteToolSchema,
  registerToolHostSchema,
  remoteCallIdentitySchema,
  remoteToolProgressSchema,
  remoteToolResultSchema,
  updateToolHostSchema,
} from './remote-tool-schemas.ts';

interface PendingCall {
  call: RemoteToolCall;
  resolve: (output: ToolExecutionOutput) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  emitProgress: ToolContext['emitProgress'];
}
interface ToolHost {
  token: string;
  registrationKeyHash: Buffer;
  originalDefinitions: RemoteToolDefinition[];
  definitions: RemoteToolDefinition[];
  tools: string[];
  listener?: (frame: RemoteToolHostFrame) => void;
  onDisconnect?: () => void;
  draining?: boolean;
  pending: Map<string, PendingCall>;
}

/** 可选宿主工具通道契约，内核和 HTTP 适配层不依赖具体协调器类型。 */
export interface RemoteToolChannel {
  register(request: RegisterToolHostRequest): RegisteredToolHost;
  unregister(hostId: string, token: string): void;
  updateTools(hostId: string, token: string, request: { tools: RemoteToolDefinition[] }): { tools: string[] };
  subscribe(
    hostId: string,
    token: string,
    listener: (frame: RemoteToolHostFrame) => void,
    onDisconnect?: () => void
  ): () => void;
  claim(hostId: string, token: string, callId: string, identity: RemoteToolCallIdentity): RemoteToolCall;
  submit(hostId: string, token: string, callId: string, submission: RemoteToolResultSubmission): void;
  progress(
    hostId: string,
    token: string,
    callId: string,
    input: RemoteToolCallIdentity & { message: string; data?: Record<string, unknown> }
  ): void;
  close(): void;
}

/** 宿主主动连接的工具执行协调器。只发布执行请求、接收结果，不调用宿主 HTTP。 */
export class RemoteToolBroker<TState = unknown> implements RemoteToolChannel {
  private hosts = new Map<string, ToolHost>();
  private closed = false;
  constructor(private readonly registry: CatalogRegistry<TState>) {}

  register(request: RegisterToolHostRequest): RegisteredToolHost {
    this.assertOpen();
    const parsed = registerToolHostSchema.parse(request);
    const registrationKeyHash = createHash('sha256').update(parsed.registrationKey).digest();
    const existing = this.hosts.get(parsed.hostId);
    if (existing) {
      if (!timingSafeEqual(existing.registrationKeyHash, registrationKeyHash)) {
        throw new AgentServiceError('TOOL_HOST_EXISTS', '工具宿主 ID 已注册，注册密钥不匹配', 409);
      }
      if (existing.draining) {
        throw new AgentServiceError('TOOL_HOST_CLOSING', '工具宿主正在退出', 409);
      }
      if (!isDeepStrictEqual(existing.originalDefinitions, parsed.tools)) {
        throw new AgentServiceError('TOOL_HOST_REGISTRATION_CONFLICT', '注册重试必须保持原工具声明', 409);
      }
      // 幂等重试只读取已提交的注册，不改变目录，活动运行期间也可恢复凭证。
      return { hostId: parsed.hostId, token: existing.token, tools: [...existing.tools] };
    }
    const host: ToolHost = {
      token: randomBytes(32).toString('hex'),
      registrationKeyHash,
      originalDefinitions: structuredClone(parsed.tools),
      definitions: [],
      tools: [],
      pending: new Map(),
    };
    this.replaceDefinitions(parsed.hostId, host, parsed.tools);
    this.hosts.set(parsed.hostId, host);
    return { hostId: parsed.hostId, token: host.token, tools: [...host.tools] };
  }

  updateTools(hostId: string, token: string, request: { tools: RemoteToolDefinition[] }): { tools: string[] } {
    const host = this.authenticate(hostId, token);
    if (host.draining) {
      throw new AgentServiceError('TOOL_HOST_CLOSING', '工具宿主正在退出', 409);
    }
    this.replaceDefinitions(hostId, host, updateToolHostSchema.parse(request).tools);
    return { tools: [...host.tools] };
  }

  private replaceDefinitions(hostId: string, host: ToolHost, definitions: RemoteToolDefinition[]): void {
    const names = new Set<string>();
    const previous = new Map(host.definitions.map((definition) => [definition.name, definition]));
    const tools = definitions.map((def) => {
      const current = this.registry.getTool(def.name);
      if (names.has(def.name) || (current && !previous.has(def.name)) || this.registry.isReservedToolName(def.name)) {
        throw new AgentServiceError('TOOL_EXISTS', `工具 ${def.name} 已注册`, 409);
      }
      if (this.registry.getSkill(def.name)) {
        throw new AgentServiceError('TOOL_NAME_CONFLICT', `工具 ${def.name} 与已有技能重名`, 409);
      }
      names.add(def.name);
      if (current && isDeepStrictEqual(previous.get(def.name), def)) {
        return current;
      }
      const inputSchema = compileRemoteToolSchema(def.inputSchema);
      const tool: ToolDefinition<unknown, TState> = {
        name: def.name,
        description: def.description,
        inputSchema,
        readOnly: def.readOnly,
        concurrencySafe: def.concurrencySafe,
        requiresApproval: def.requiresApproval,
        allowSessionAutoApprove: def.allowSessionAutoApprove,
        timeoutMs: def.timeoutMs,
        maxTimeoutMs: def.maxTimeoutMs,
        maxOutputChars: def.maxOutputChars,
        catalog: { visibility: 'deferred', category: def.category ?? 'remote', tags: def.tags },
        execute: (input, ctx) => this.dispatch(hostId, host, def.name, input, ctx),
      };
      return tool;
    });
    const snapshot = structuredClone(definitions);
    this.registry.upsertToolSource(`remote:${hostId}`, tools, { metadata: { kind: 'remote' } });
    host.definitions = snapshot;
    host.tools = [...names];
  }

  unregister(hostId: string, token: string): void {
    const host = this.authenticate(hostId, token);
    this.registry.removeToolSource(`remote:${hostId}`);
    host.draining = true;
    for (const pending of host.pending.values()) {
      if (pending.call.status !== 'queued') {
        continue;
      }
      pending.cleanup();
      pending.reject(new AgentServiceError('TOOL_HOST_CLOSING', '工具宿主已下线，未领取的调用取消', 409));
    }
    this.finishDraining(hostId, host);
  }

  /** 同一宿主只允许一个执行通道。重连得到未结算快照，不重新分派已领取调用。 */
  subscribe(
    hostId: string,
    token: string,
    listener: (frame: RemoteToolHostFrame) => void,
    onDisconnect?: () => void
  ): () => void {
    const host = this.authenticate(hostId, token);
    if (host.listener) {
      throw new AgentServiceError('TOOL_HOST_CONNECTED', '工具宿主已有执行通道', 409);
    }
    host.listener = listener;
    host.onDisconnect = onDisconnect;
    try {
      listener({
        type: 'host_snapshot',
        hostId,
        calls: [...host.pending.values()].map((p) => structuredClone(p.call)),
      });
    } catch (error) {
      host.listener = undefined;
      host.onDisconnect = undefined;
      throw error;
    }
    return () => {
      if (host.listener !== listener) {
        return;
      }
      host.listener = undefined;
      host.onDisconnect = undefined;
    };
  }

  claim(hostId: string, token: string, callId: string, identity: RemoteToolCallIdentity): RemoteToolCall {
    const pending = this.findCall(hostId, token, callId, remoteCallIdentitySchema.parse(identity));
    if (pending.call.status !== 'queued') {
      throw new AgentServiceError('TOOL_CALL_CLAIMED', '调用已领取，不能重复执行', 409);
    }
    pending.call.status = 'claimed';
    return structuredClone(pending.call);
  }

  submit(hostId: string, token: string, callId: string, submission: RemoteToolResultSubmission): void {
    const parsed = remoteToolResultSchema.parse(submission);
    const pending = this.findCall(hostId, token, callId, parsed);
    if (pending.call.status !== 'claimed') {
      throw new AgentServiceError('TOOL_CALL_NOT_CLAIMED', '先领取调用再提交结果', 409);
    }
    pending.cleanup();
    pending.resolve(structuredClone(parsed.output));
    const host = this.hosts.get(hostId)!;
    this.finishDraining(hostId, host);
  }

  progress(
    hostId: string,
    token: string,
    callId: string,
    input: RemoteToolCallIdentity & { message: string; data?: Record<string, unknown> }
  ): void {
    const parsed = remoteToolProgressSchema.parse(input);
    const pending = this.findCall(hostId, token, callId, parsed);
    if (pending.call.status !== 'claimed') {
      throw new AgentServiceError('TOOL_CALL_NOT_CLAIMED', '调用尚未领取', 409);
    }
    pending.emitProgress?.(parsed.message, parsed.data);
  }

  close(): void {
    this.closed = true;
    for (const [hostId, host] of this.hosts) {
      this.registry.removeToolSource(`remote:${hostId}`);
      for (const pending of [...host.pending.values()]) {
        pending.cleanup();
        pending.reject(new AgentServiceError('TOOL_HOST_CLOSED', '工具协调器已关闭', 503));
      }
      this.disconnect(host);
    }
    this.hosts.clear();
  }

  private disconnect(host: ToolHost): void {
    const notify = host.onDisconnect;
    host.onDisconnect = undefined;
    host.listener = undefined;
    try {
      notify?.();
    } catch (error) {
      console.error('[RemoteTools] 执行通道关闭通知失败:', error);
    }
  }

  private finishDraining(hostId: string, host: ToolHost): void {
    if (!host.draining || host.pending.size) {
      return;
    }
    this.hosts.delete(hostId);
    this.disconnect(host);
  }

  private dispatch(
    hostId: string,
    host: ToolHost,
    toolName: string,
    input: unknown,
    ctx: ToolContext<TState>
  ): Promise<ToolExecutionOutput> {
    this.assertOpen();
    ctx.signal.throwIfAborted();
    if (host.draining || !host.tools.includes(toolName)) {
      throw new AgentServiceError('TOOL_HOST_CLOSING', `工具 ${toolName} 已下线`, 409);
    }
    if (!host.listener) {
      throw new AgentServiceError('TOOL_HOST_OFFLINE', `工具宿主 ${hostId} 未连接`, 503);
    }
    const call: RemoteToolCall = {
      callId: randomUUID(),
      hostId,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      toolCallId: ctx.toolCallId,
      toolName,
      input: structuredClone(input),
      status: 'queued',
    };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        ctx.signal.removeEventListener('abort', onAbort);
        host.pending.delete(call.callId);
      };
      const onAbort = () => {
        cleanup();
        // 取消事实通知宿主；失败不妨碍本地结算，远端仍须在重连快照中核对活动调用。
        try {
          host.listener?.({ type: 'tool_cancelled', call: structuredClone(call) });
        } catch (error) {
          console.error('[RemoteTools] 取消通知失败:', error);
        }
        reject(new AgentServiceError('TOOL_CALL_CANCELLED', '工具调用已取消或超时', 409));
        this.finishDraining(hostId, host);
      };
      host.pending.set(call.callId, { call, resolve, reject, cleanup, emitProgress: ctx.emitProgress });
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      try {
        host.listener!({ type: 'tool_requested', call: structuredClone(call) });
      } catch (error) {
        // 发送失败并不代表宿主没收到；保留调用供重连快照恢复，由取消/超时统一结算。
        this.disconnect(host);
        console.error('[RemoteTools] 执行通道发送失败，调用等待重连或超时:', error);
      }
    });
  }

  private findCall(hostId: string, token: string, callId: string, identity: RemoteToolCallIdentity): PendingCall {
    const pending = this.authenticate(hostId, token).pending.get(callId);
    if (!pending) {
      throw new AgentServiceError('TOOL_CALL_NOT_FOUND', '调用已结算、取消或不存在', 404);
    }
    if (pending.call.runId !== identity.runId || pending.call.toolCallId !== identity.toolCallId) {
      throw new AgentServiceError('TOOL_CALL_MISMATCH', 'runId 与 toolCallId 不匹配', 409);
    }
    return pending;
  }

  private authenticate(hostId: string, token: string): ToolHost {
    this.assertOpen();
    const host = this.hosts.get(hostId);
    const actual = Buffer.from(token);
    const expected = Buffer.from(host?.token ?? '');
    if (!host || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new AgentServiceError('TOOL_HOST_UNAUTHORIZED', '工具宿主凭证无效', 401);
    }
    return host;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AgentServiceError('TOOL_HOST_CLOSED', '工具协调器已关闭', 503);
    }
  }
}
