import type {
  AgentError,
  ContentBlock,
  ImportedSkillRecord,
  InternalMessage,
  ProtocolFamily,
  RunRecord,
  RunStatus,
  SessionApprovalMode,
  SessionRecord,
  SideSession,
  SubagentSession,
  TokenUsage,
} from '#agent/protocol/types.ts';
import { upgradeStoredMessage, upgradeStoredSelection } from '#agent/storage/protocol-upgrade.ts';
import type { DurableApprovalResumeContext, DurablePendingApproval } from '#agent/storage/session-repository.ts';

export interface RawPendingApprovalRow {
  run_id: string;
  session_id: string;
  assistant_message_id: string;
  tool_call_id: string;
  tool_name: string;
  input_json: string;
  allow_session_auto_approve: number;
  expires_at: number | null;
  resume_context_json: string;
  created_at: number;
}

/** sessions 表的原始行（snake_case），仅在 SQLite 存储层内部映射为领域类型。 */
export interface RawSessionRow {
  id: string;
  title: string | null;
  active_leaf_id: string | null;
  branch_version: number;
  domain_state_json: string;
  system_prompt: string | null;
  auto_approved_tools_json?: string | null;
  approval_mode: SessionApprovalMode;
  context_summary: string | null;
  context_summary_until_id: string | null;
  subagent_json: string | null;
  side_json: string | null;
  created_at: number;
  updated_at: number;
}

/** messages 表的原始行；content_json 与 usage_json 为 JSON 文本。 */
export interface RawMessageRow {
  id: string;
  parent_id: string | null;
  session_id: string;
  run_id: string | null;
  role: 'user' | 'assistant' | 'tool';
  content_json: string;
  model: string | null;
  protocol: ProtocolFamily | null;
  usage_json: string | null;
  model_state_json: string | null;
  created_at: number;
}

/** runs 表的原始行；total_usage_json 与 error_json 为 JSON 文本。 */
export interface RawRunRow {
  id: string;
  session_id: string;
  status: RunStatus;
  trigger_message_id: string | null;
  leaf_message_id: string | null;
  total_usage_json: string | null;
  error_json: string | null;
  branch_version: number;
  started_at: number;
  ended_at: number | null;
}

/** 运行追踪事件的原始行（映射自 session_events）。 */
export interface RawEventRow {
  id: number;
  run_id: string;
  session_id: string;
  seq: number;
  type: string;
  payload_json: string;
  created_at: number;
}

export interface RawImportedSkillRow {
  name: string;
  definition_json: string;
  analysis_json: string | null;
  created_at: number;
  updated_at: number;
}

/** 会话不存在时的统一异常；仓储层不做 HTTP 映射，由服务层决定状态码。 */
export function sessionNotFound(sessionId: string): Error {
  return new Error(`Session not found: ${sessionId}`);
}

export function mapSession<TState>(row: RawSessionRow): SessionRecord<TState> {
  const autoApprovedTools: unknown =
    row.auto_approved_tools_json == null ? [] : JSON.parse(row.auto_approved_tools_json);
  if (
    !Array.isArray(autoApprovedTools) ||
    !autoApprovedTools.every((item): item is string => typeof item === 'string')
  ) {
    throw new Error(`Invalid approval whitelist stored for session ${row.id}`);
  }
  return {
    id: row.id,
    title: row.title,
    activeLeafId: row.active_leaf_id,
    domainState: JSON.parse(row.domain_state_json) as TState,
    systemPrompt: row.system_prompt ?? null,
    autoApprovedTools,
    approvalMode: row.approval_mode,
    contextSummary: row.context_summary ?? null,
    contextSummaryUntilId: row.context_summary_until_id ?? null,
    ...(row.subagent_json ? { subagent: JSON.parse(row.subagent_json) as SubagentSession } : {}),
    ...(row.side_json ? { side: JSON.parse(row.side_json) as SideSession } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** JSON 字段在此解析；可选字段缺失时统一转为 undefined。 */
export function mapMessage(r: RawMessageRow): InternalMessage {
  return upgradeStoredMessage({
    id: r.id,
    parentId: r.parent_id,
    sessionId: r.session_id,
    runId: r.run_id ?? undefined,
    role: r.role,
    content: JSON.parse(r.content_json) as ContentBlock[],
    createdAt: r.created_at,
    model: r.model ?? undefined,
    protocol: r.protocol ?? undefined,
    usage: r.usage_json ? (JSON.parse(r.usage_json) as TokenUsage) : undefined,
    ...(r.model_state_json ? JSON.parse(r.model_state_json) : {}),
  });
}

export function mapRunRecord(r: RawRunRow): RunRecord {
  return {
    id: r.id,
    sessionId: r.session_id,
    status: r.status,
    triggerMessageId: r.trigger_message_id,
    leafMessageId: r.leaf_message_id,
    totalUsage: r.total_usage_json ? (JSON.parse(r.total_usage_json) as TokenUsage) : null,
    error: r.error_json ? (JSON.parse(r.error_json) as AgentError) : null,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

export function mapPendingApproval(row: RawPendingApprovalRow): DurablePendingApproval {
  const resumeContext = JSON.parse(row.resume_context_json) as DurableApprovalResumeContext;
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    assistantMessageId: row.assistant_message_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    input: JSON.parse(row.input_json) as Record<string, unknown>,
    allowSessionAutoApprove: row.allow_session_auto_approve !== 0,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    resumeContext: {
      ...resumeContext,
      modelSelection: upgradeStoredSelection(resumeContext.modelSelection),
      ...(resumeContext.fallbackModel ? { fallbackModel: upgradeStoredSelection(resumeContext.fallbackModel) } : {}),
    },
    createdAt: row.created_at,
  };
}

export function mapImportedSkill(row: RawImportedSkillRow): ImportedSkillRecord {
  const { library, ...definition } = JSON.parse(row.definition_json) as ImportedSkillRecord['definition'] & {
    library?: ImportedSkillRecord['library'];
  };
  return {
    definition,
    ...(library ? { library } : {}),
    ...(row.analysis_json ? { analysis: JSON.parse(row.analysis_json) as ImportedSkillRecord['analysis'] } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
