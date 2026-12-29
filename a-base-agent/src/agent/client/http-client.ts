/**
 * 浏览器安全的 HTTP/SSE 客户端：命令与查询通过 HTTP 发送，会话事实通过 SSE 流接收。
 * 不依赖 Node 或存储层；UI 与 CLI 只通过本客户端与服务通信。
 */
import type {
  AgentEventEnvelope,
  AgentEventPage,
  AgentEventQuery,
  AgentTraces,
  AppendReferencesRequest,
  AppendReferencesResult,
  ApprovalAction,
  BackgroundTaskOutputSlice,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  CompactionResult,
  CreateModeRequest,
  CreateModelRequest,
  ForkSessionRequest,
  ForkSessionResult,
  HealthInfo,
  InternalMessage,
  ModelCallPage,
  ModelCallQuery,
  ModelConfigMutation,
  ModelSelection,
  ProtocolFamily,
  PublicModeDefinition,
  PublicModelsConfig,
  PublicSubagentDefinition,
  QuestionAnswer,
  ReferenceInboxSummary,
  RegisterToolHostRequest,
  RegisteredToolHost,
  RemoteToolCall,
  RemoteToolCallIdentity,
  RemoteToolHostFrame,
  RemoteToolResultSubmission,
  RunRecord,
  RunState,
  SessionApprovalMode,
  SessionDirectory,
  SessionHistory,
  SessionMetaPatch,
  SessionRecord,
  SessionSnapshot,
  SessionState,
  StartedRun,
  StartRunRequest,
  SteerRunRequest,
  SwitchBranchOptions,
  SwitchBranchResult,
  UpdateModeRequest,
  UpdateModelRequest,
  UpdateProtocolRequest,
} from '#agent/protocol/types.ts';
import { readSseFrames } from './sse.ts';

/** HTTP 请求失败时抛出的错误，status 为服务端返回的状态码（如 404 表示会话不存在，409 表示会话忙碌）。 */
export class AgentClientError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'AgentClientError';
    this.status = status;
    this.code = code;
  }
}

/** SSE 解析后的帧：agent_event 为单条事件，session_snapshot 为权威会话快照；心跳帧不会产出。 */
export type AgentTransportFrame<TState, TSnapshot = SessionSnapshot<TState>> =
  | { type: 'agent_event'; event: AgentEventEnvelope<TState> }
  | { type: 'session_snapshot'; snapshot: TSnapshot }
  | { type: 'connected'; replayTruncated: boolean };

export type SessionDirectoryFrame<TState> =
  | { type: 'session_directory'; directory: SessionDirectory<TState> }
  | { type: 'agent_event'; event: AgentEventEnvelope<TState> };

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 统一构造查询参数：跳过 undefined/null，数组按重复键拼接。 */
function buildParams(query: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, String(item));
      }
      continue;
    }
    params.set(key, String(value));
  }
  return params;
}

/** Transport adapter: commands and queries use HTTP; facts arrive through SSE. */
export class HttpAgentClient<TState = unknown> {
  private baseURL: string;
  private signal?: AbortSignal;
  private apiToken?: string;
  // 去掉末尾斜杠，保证与以 / 开头的路径拼接时只有一个斜杠
  constructor(baseURL = '', signal?: AbortSignal, options?: { apiToken?: string }) {
    this.baseURL = baseURL.replace(/\/$/, '');
    this.signal = signal;
    this.apiToken = options?.apiToken?.trim() || undefined;
  }

  /** 发送 JSON 请求；非 2xx 响应抛出 AgentClientError，错误信息优先取 JSON 响应体中的 error 字段。 */
  private async request<T>(path: string, method = 'GET', body?: unknown, token?: string): Promise<T> {
    const bearerToken = token ?? this.apiToken;
    const response = await fetch(this.baseURL + path, {
      method,
      signal: this.signal,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(bearerToken === undefined ? {} : { Authorization: `Bearer ${bearerToken}` }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      // 错误体为 JSON 时取 error 字段，否则使用原始文本
      if (response.headers.get('content-type')?.includes('application/json')) {
        const content = await response.json();
        throw new AgentClientError(String(content.error), response.status, content.code);
      }
      throw new AgentClientError(await response.text(), response.status);
    }
    return response.json() as Promise<T>;
  }

  getModels(): Promise<PublicModelsConfig> {
    return this.request('/api/models');
  }
  createModel(body: CreateModelRequest): Promise<ModelConfigMutation> {
    return this.request('/api/models', 'POST', body);
  }
  updateModel(key: string, body: UpdateModelRequest): Promise<ModelConfigMutation> {
    return this.request(`/api/models/${encodeURIComponent(key)}`, 'PATCH', body);
  }
  deleteModel(key: string): Promise<PublicModelsConfig> {
    return this.request(`/api/models/${encodeURIComponent(key)}`, 'DELETE');
  }
  updateProtocol(protocol: ProtocolFamily, body: UpdateProtocolRequest): Promise<PublicModelsConfig> {
    return this.request(`/api/models/protocols/${encodeURIComponent(protocol)}`, 'PATCH', body);
  }
  getHealth(): Promise<HealthInfo> {
    return this.request('/api/health');
  }
  skills(action: string, id?: string, body?: Record<string, unknown>) {
    switch (action) {
      case 'list':
        return this.request('/api/skills?' + new URLSearchParams(body as Record<string, string>));
      case 'get': {
        const name = id?.trim();
        if (!name) {
          throw Error('缺少技能名称');
        }
        return this.request('/api/skills/' + encodeURIComponent(name));
      }
      case 'update':
        return this.request('/api/skills', 'PATCH', body);
      case 'sync':
      case 'import':
      case 'analysis':
        return this.request('/api/skills/' + action, 'POST', body);
      default:
        throw Error('未知技能命令');
    }
  }
  listModes(): Promise<{ modes: PublicModeDefinition[] }> {
    return this.request('/api/modes');
  }
  getMode(id: string): Promise<PublicModeDefinition> {
    return this.request(`/api/modes/${encodeURIComponent(id)}`);
  }
  createMode(body: CreateModeRequest): Promise<PublicModeDefinition> {
    return this.request('/api/modes', 'POST', body);
  }
  updateMode(id: string, body: UpdateModeRequest): Promise<PublicModeDefinition> {
    return this.request(`/api/modes/${encodeURIComponent(id)}`, 'PATCH', body);
  }
  deleteMode(id: string): Promise<{ ok: true }> {
    return this.request(`/api/modes/${encodeURIComponent(id)}`, 'DELETE');
  }
  listSubagents(): Promise<{ subagents: PublicSubagentDefinition[] }> {
    return this.request('/api/subagents');
  }
  getRun(runId: string): Promise<RunRecord> {
    return this.request(`/api/runs/${encodeURIComponent(runId)}`);
  }
  getRunState(runId: string): Promise<RunState> {
    return this.request(`/api/runs/${encodeURIComponent(runId)}/state`);
  }
  registerToolHost(request: RegisterToolHostRequest): Promise<RegisteredToolHost> {
    return this.request('/api/tool-hosts', 'POST', request);
  }
  updateToolHostTools(
    hostId: string,
    token: string,
    tools: RegisterToolHostRequest['tools']
  ): Promise<{ tools: string[] }> {
    return this.request(`/api/tool-hosts/${encodeURIComponent(hostId)}/tools`, 'PUT', { tools }, token);
  }
  unregisterToolHost(hostId: string, token: string): Promise<{ ok: true }> {
    return this.request(`/api/tool-hosts/${encodeURIComponent(hostId)}`, 'DELETE', undefined, token);
  }
  claimToolCall(
    hostId: string,
    token: string,
    callId: string,
    identity: RemoteToolCallIdentity
  ): Promise<RemoteToolCall> {
    return this.request(
      `/api/tool-hosts/${encodeURIComponent(hostId)}/calls/${encodeURIComponent(callId)}/claim`,
      'POST',
      identity,
      token
    );
  }
  submitToolResult(
    hostId: string,
    token: string,
    callId: string,
    result: RemoteToolResultSubmission
  ): Promise<{ ok: true }> {
    return this.request(
      `/api/tool-hosts/${encodeURIComponent(hostId)}/calls/${encodeURIComponent(callId)}/result`,
      'POST',
      result,
      token
    );
  }
  reportToolProgress(
    hostId: string,
    token: string,
    callId: string,
    progress: RemoteToolCallIdentity & { message: string; data?: Record<string, unknown> }
  ): Promise<{ ok: true }> {
    return this.request(
      `/api/tool-hosts/${encodeURIComponent(hostId)}/calls/${encodeURIComponent(callId)}/progress`,
      'POST',
      progress,
      token
    );
  }
  async *streamToolHost(hostId: string, token: string, signal: AbortSignal): AsyncGenerator<RemoteToolHostFrame> {
    for await (const frame of this.streamFrames(
      `/api/tool-hosts/${encodeURIComponent(hostId)}/events`,
      signal,
      undefined,
      token
    )) {
      if (['host_snapshot', 'tool_requested', 'tool_cancelled'].includes(frame.event)) {
        yield frame.data as RemoteToolHostFrame;
      }
    }
  }
  queryModelCalls(query: ModelCallQuery = {}): Promise<ModelCallPage> {
    return this.request(`/api/model-calls?${buildParams({ ...query })}`);
  }
  queryEvents(query: AgentEventQuery = {}): Promise<AgentEventPage<TState>> {
    return this.request(`/api/events?${buildParams({ ...query })}`);
  }
  getTraces(id: string, query: Omit<AgentEventQuery, 'sessionId'> = {}): Promise<AgentTraces> {
    const params = buildParams({ ...query });
    return this.request(`/api/sessions/${encodeURIComponent(id)}/traces?${params}`);
  }
  getJsonlTraces(
    id: string,
    limit = 150
  ): Promise<{ source: 'jsonl'; sessionId: string; enabled: boolean; lines: string[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/traces/jsonl?limit=${limit}`);
  }
  listSessions(): Promise<{ sessions: SessionRecord<TState>[] }> {
    return this.request('/api/sessions');
  }
  getSessionState(id: string): Promise<SessionState<TState>> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/state`);
  }
  getSessionHistory(id: string): Promise<SessionHistory> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/history`);
  }
  getSessionDirectory(): Promise<SessionDirectory<TState>> {
    return this.request('/api/session-directory');
  }
  getSession(id: string): Promise<SessionSnapshot<TState>> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`);
  }
  createSession(
    title: string,
    id?: string,
    options?: {
      approvalMode?: SessionApprovalMode | null;
    }
  ): Promise<{ session: SessionRecord<TState> }> {
    return this.request('/api/sessions', 'POST', { title, id, ...options });
  }
  updateSession(id: string, patch: SessionMetaPatch): Promise<{ session: SessionRecord<TState> }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, 'PATCH', patch);
  }
  deleteSession(id: string): Promise<{ sessions: SessionRecord<TState>[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}`, 'DELETE');
  }
  forkSession(id: string, request?: ForkSessionRequest): Promise<ForkSessionResult<TState>> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/fork`, 'POST', request ?? {});
  }
  switchBranch(
    id: string,
    leafMessageId: string | null,
    options?: SwitchBranchOptions
  ): Promise<SwitchBranchResult & { session: SessionRecord<TState>; activeBranch: InternalMessage[] }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/branch`, 'POST', {
      leafMessageId,
      ...options,
    });
  }
  startRun(id: string, request: StartRunRequest): Promise<StartedRun> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/runs`, 'POST', request);
  }
  interruptRun(
    id: string,
    runId: string,
    request: ModelSelection & Pick<StartRunRequest, 'references' | 'fallbackModel'> & { input: string }
  ): Promise<StartedRun> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/interrupt`, 'POST', { ...request, runId });
  }
  async appendReferences(id: string, request: AppendReferencesRequest): Promise<AppendReferencesResult> {
    const receipt = await this.request<AppendReferencesResult>(
      `/api/sessions/${encodeURIComponent(id)}/references`,
      'POST',
      request
    );
    if (
      !isCount(receipt?.queued) ||
      !isCount(receipt.duplicates) ||
      receipt.queued + receipt.duplicates !== request.references.length
    ) {
      throw new Error('参考资料接收回执无效，请核对会话记录');
    }
    return receipt;
  }
  async getReferenceInboxStats(id: string): Promise<ReferenceInboxSummary> {
    const stats = await this.request<ReferenceInboxSummary>(`/api/sessions/${encodeURIComponent(id)}/references`);
    const counts = stats?.counts;
    if (
      !counts ||
      ![counts.pending, counts.committed, counts.expired, counts.stale, counts.skipped, stats.pendingTokens].every(
        isCount
      ) ||
      stats.pending !== counts.pending ||
      (stats.pending === 0 ? stats.oldestPendingAgeMs !== null : !isCount(stats.oldestPendingAgeMs)) ||
      !stats.reasons ||
      typeof stats.reasons !== 'object' ||
      Array.isArray(stats.reasons) ||
      !Object.values(stats.reasons).every(isCount)
    ) {
      throw new Error('参考资料收件箱统计无效');
    }
    return stats;
  }
  steerRun(
    id: string,
    request: SteerRunRequest
  ): Promise<{ ok: true; runId: string; steeringId: string; queuedCount: number }> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/steer`, 'POST', request);
  }
  abortRun(runId: string): Promise<unknown> {
    return this.request(`/api/runs/${encodeURIComponent(runId)}/abort`, 'POST');
  }
  answerQuestion(runId: string, questionId: string, answer: QuestionAnswer): Promise<{ ok: true }> {
    return this.request(`/api/runs/${encodeURIComponent(runId)}/answer`, 'POST', { questionId, answer });
  }
  approveTool(
    runId: string,
    toolCallId: string,
    decision: boolean | ApprovalAction,
    feedback?: string
  ): Promise<unknown> {
    const body =
      typeof decision === 'boolean'
        ? { toolCallId, approved: decision, ...(feedback ? { feedback } : {}) }
        : { toolCallId, decision, ...(feedback ? { feedback } : {}) };
    return this.request(`/api/runs/${encodeURIComponent(runId)}/approve`, 'POST', body);
  }
  compact(id: string, selection: ModelSelection): Promise<CompactionResult<TState>> {
    return this.request(`/api/sessions/${encodeURIComponent(id)}/compact`, 'POST', selection);
  }
  cancelCompaction(id: string, operationId?: string): Promise<{ ok: boolean }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/compact/cancel`,
      'POST',
      operationId ? { operationId } : {}
    );
  }
  listTasks(id: string, status?: BackgroundTaskStatus): Promise<{ tasks: BackgroundTaskRecord[] }> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request(`/api/sessions/${encodeURIComponent(id)}/tasks${qs}`);
  }
  getTaskOutput(
    id: string,
    taskId: string,
    options?: { offset?: number; limit?: number; tailChars?: number }
  ): Promise<BackgroundTaskOutputSlice> {
    const params = buildParams({ ...options }).toString();
    const qs = params ? `?${params}` : '';
    return this.request(`/api/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}${qs}`);
  }
  cancelTask(
    id: string,
    taskId: string,
    reason?: string
  ): Promise<{ ok: true; taskId: string; cancelled: boolean; task: BackgroundTaskRecord }> {
    return this.request(
      `/api/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/cancel`,
      'POST',
      reason ? { reason } : {}
    );
  }

  /** 订阅会话事件流：cursor 通过 Last-Event-ID 请求补发，中止通过 signal 完成。 */
  async *streamSession(
    id: string,
    signal: AbortSignal,
    cursor?: number
  ): AsyncGenerator<AgentTransportFrame<TState>, undefined, unknown> {
    yield* this.streamSessionView<SessionSnapshot<TState>>(id, signal, cursor, 'legacy');
  }

  streamSessionState(id: string, signal: AbortSignal, cursor?: number) {
    return this.streamSessionView<SessionState<TState>>(id, signal, cursor, 'state');
  }

  async *streamSessionDirectory(signal: AbortSignal): AsyncGenerator<SessionDirectoryFrame<TState>> {
    for await (const frame of this.streamFrames('/api/session-directory/events', signal)) {
      if (frame.event === 'session_directory') {
        yield { type: 'session_directory', directory: frame.data as SessionDirectory<TState> };
      } else if (frame.event === 'agent_event') {
        yield { type: 'agent_event', event: frame.data as AgentEventEnvelope<TState> };
      }
    }
  }

  private async *streamFrames(path: string, signal: AbortSignal, cursor?: number, token = this.apiToken) {
    const headers: Record<string, string> = {};
    if (cursor !== undefined) {
      headers['Last-Event-ID'] = String(cursor);
    }
    if (token !== undefined) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(`${this.baseURL}${path}`, { signal, headers });
    if (!response.ok) {
      throw new AgentClientError(await response.text(), response.status);
    }
    yield* readSseFrames(response, signal);
  }

  private async *streamSessionView<TSnapshot>(
    id: string,
    signal: AbortSignal,
    cursor: number | undefined,
    view: 'state' | 'legacy'
  ): AsyncGenerator<AgentTransportFrame<TState, TSnapshot>, undefined, unknown> {
    for await (const frame of this.streamFrames(
      `/api/sessions/${encodeURIComponent(id)}/events?view=${view}`,
      signal,
      cursor
    )) {
      if (frame.event === 'agent_event') {
        yield { type: 'agent_event', event: frame.data as AgentEventEnvelope<TState> };
      } else if (frame.event === 'session_snapshot') {
        yield { type: 'session_snapshot', snapshot: frame.data as TSnapshot };
      } else if (frame.event === 'connected') {
        const replayTruncated = (frame.data as { replayTruncated?: unknown }).replayTruncated === true;
        yield { type: 'connected', replayTruncated };
      }
    }
  }
}
