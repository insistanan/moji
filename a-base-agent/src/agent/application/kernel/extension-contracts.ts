import type {
  AgentHookContext,
  InternalMessage,
  ModeDefinition,
  ModelRequest,
  SessionRecord,
  ToolCallBlock,
  ToolContext,
  ToolDefinition,
} from '#agent/protocol/types.ts';

/** 扩展只能取得副本；不开放仓储与治理注册表。 */
export interface ExtensionSessionReadView<TState> {
  getSession(sessionId: string): Promise<Readonly<SessionRecord<TState>> | null>;
  getDomainState(sessionId: string): Promise<Readonly<TState>>;
  getActiveMode(sessionId: string, runId?: string): Promise<Readonly<ModeDefinition> | undefined>;
  /** 当前激活分支的消息副本（根到叶子）；不含旁支，供增量抽取按真实分支范围取原文。 */
  getActiveBranch(sessionId: string): Promise<readonly InternalMessage[]>;
  runWhileSessionIdle<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T>;
}

/** 返回 undefined 表示与本工具无关；其余裁决只能增加限制。 */
export type ExtensionToolAuthorizer<TState> = (request: {
  tc: ToolCallBlock;
  tool: ToolDefinition<any, TState>;
  parsedInput: unknown;
  ctx: ToolContext<TState>;
}) => { earlyError?: string; needsApproval?: true; forceApproval?: true; allowSessionAutoApprove?: false } | void;

export interface ContextContribution {
  id: string;
  placement: 'system_prefix' | 'ephemeral_tail';
  kind: 'instruction' | 'reference_data';
  text: string;
  /** 使用底座一致的文本估算口径；超出整段省略或报错，不截断语义。 */
  maxTokens?: number;
  onBudgetExceeded?: 'omit' | 'error';
}

export type ContextContributor<TState> = (
  context: AgentHookContext<TState> & { request: ModelRequest }
) => readonly ContextContribution[] | Promise<readonly ContextContribution[]>;
