import { randomUUID } from 'node:crypto';
import { generateBranchSummary } from '#agent/application/compaction/branch-summary.ts';
import type { CompactionSummaries } from '#agent/application/compaction/compaction-summaries.ts';
import {
  DEFAULT_SUBAGENT_MAX_DEPTH,
  SUBAGENT_TOOL_NAME,
  type SubagentAccess,
  type SubagentApproval,
} from '#agent/application/subagents/policy.ts';
import { runSubagentSession } from '#agent/application/subagents/session-runner.ts';
import type { TaskWakeQueue } from '#agent/application/tasks/task-wake-queue.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import {
  type AgentEvent,
  type AgentEventEnvelope,
  type ForkSessionRequest,
  type ForkSessionResult,
  type InternalMessage,
  MAX_SIDE_SESSION_DEPTH,
  SESSION_APPROVAL_MODES,
  type SessionApprovalMode,
  type SessionMetaPatch,
  type SessionRecord,
  type StartRunRequest,
  type SwitchBranchOptions,
  type SwitchBranchResult,
} from '#agent/protocol/types.ts';
import {
  buildPathToMessage,
  collectAbandonedBranchMessages,
  trimToSafeBranchPrefix,
  validateBranchTarget,
} from '#agent/runtime/context/branch-navigation.ts';
import type { BackgroundTaskManager } from '#agent/runtime/tasks/background-tasks.ts';
import type { SubagentSessionRepository } from '#agent/storage/session-repository.ts';
import type { LaunchedRun } from './run-lifecycle.ts';
import type { AgentServiceConfig } from './service-config.ts';
import { AgentServiceError } from './service-error.ts';
import type { SessionActivity } from './session-activity.ts';

/** 校验子代理策略配置：必须具备子会话仓储能力、合法深度上限及只读直出工具。 */
export function validateSubagentPolicy<TState>(config: AgentServiceConfig<TState>): void {
  if (!config.subagentPolicy) {
    return;
  }
  if (!config.repo.createSubagentSession) {
    throw new Error('Subagents require a repository that supports child sessions');
  }
  const depth = config.subagentPolicy.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
  if (!Number.isSafeInteger(depth) || depth < 1) {
    throw new Error('Invalid maximum subagent depth');
  }
  if (
    !config.subagentPolicy.modeId.trim() ||
    config.subagentPolicy.tools.some(
      (tool) =>
        tool.readOnly !== true ||
        (tool.catalog?.visibility ?? 'direct') !== 'direct' ||
        tool.name === SUBAGENT_TOOL_NAME
    )
  ) {
    throw new Error('Subagents require a fixed mode and explicitly read-only direct tools');
  }
}

interface SessionTreeDeps<TState> {
  config: AgentServiceConfig<TState>;
  activity: SessionActivity<TState>;
  compactionSummaries: CompactionSummaries;
  taskManager: BackgroundTaskManager;
  taskWakes: TaskWakeQueue;
  shutdown: AbortSignal;
  assertOpen: () => void;
  requireSession: (sessionId: string) => Promise<SessionRecord<TState>>;
  requireAvailableSession: (sessionId: string) => Promise<SessionRecord<TState>>;
  assertUserManagedSession: (session: SessionRecord<TState>) => void;
  runWhileSessionIdle: <T>(sessionId: string, operation: () => T | Promise<T>) => Promise<T>;
  mutateSession: <T>(sessionId: string, operation: (session: SessionRecord<TState>) => T | Promise<T>) => Promise<T>;
  drainPendingWakes: (sessionId: string) => Promise<void>;
  invalidateEstimate: (sessionId: string) => void;
  publish: (sessionId: string, event: AgentEvent<TState>, committed?: AgentEventEnvelope<TState>) => Promise<void>;
  launchSubagentRun: (
    sessionId: string,
    request: StartRunRequest,
    subagent: {
      signal: AbortSignal;
      inheritedApproval: SubagentApproval<TState>;
      inheritedAccess: SubagentAccess<TState>;
      target: ResolvedModelTarget;
      rootRunId: string;
    }
  ) => Promise<LaunchedRun<TState>>;
}

/** 会话生命周期与消息树操作：创建/更新、分支切换（含旧分支摘要）、侧边分叉、后代级联删除与子代理子会话。 */
export function createSessionTreeService<TState>(deps: SessionTreeDeps<TState>) {
  function validateApprovalMode(value: SessionApprovalMode | undefined | null): void {
    if (value != null && !SESSION_APPROVAL_MODES.includes(value)) {
      throw new AgentServiceError('INVALID_APPROVAL_MODE', '无效的会话授权档位', 400);
    }
  }

  async function saveSessionPatch(sessionId: string, patch: SessionMetaPatch): Promise<SessionRecord<TState>> {
    const session = await deps.config.repo.updateSessionMeta(sessionId, patch);
    await deps.publish(sessionId, { type: 'session_updated', sessionId, session });
    return session;
  }

  /** 会话 ID 仅允许 [a-zA-Z0-9_-]，与 JSONL 文件名的清洗规则一致。 */
  const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

  async function commitBranchLeaf(sessionId: string, leafMessageId: string | null): Promise<void> {
    deps.compactionSummaries.invalidate(sessionId);
    await deps.config.repo.switchBranchLeaf(sessionId, leafMessageId);
    await deps.publish(sessionId, { type: 'branch_switched', sessionId, leafMessageId });
  }

  async function createSession(
    title: string,
    id = `session-${randomUUID()}`,
    options?: {
      approvalMode?: SessionApprovalMode | null;
    }
  ): Promise<SessionRecord<TState>> {
    deps.assertOpen();
    if (!SESSION_ID_PATTERN.test(id) || !title.trim()) {
      throw new AgentServiceError('INVALID_SESSION', '会话 ID 或标题无效');
    }
    validateApprovalMode(options?.approvalMode);
    return deps.activity.reserve(id, { id: randomUUID(), kind: 'extension' }, async () => {
      if (await deps.config.repo.getSession(id)) {
        throw new AgentServiceError('SESSION_EXISTS', '会话已存在', 409);
      }
      let session = await deps.config.repo.ensureSession(id, deps.config.createInitialState(), title.trim());
      if (options?.approvalMode !== undefined) {
        session = await deps.config.repo.updateSessionMeta(id, { approvalMode: options.approvalMode });
      }
      deps.config.onSessionCreated?.(id);
      await deps.publish(id, { type: 'session_created', sessionId: id, session });
      return session;
    });
  }

  async function updateSession(sessionId: string, patch: SessionMetaPatch): Promise<SessionRecord<TState>> {
    const { approvalMode } = patch;
    if (approvalMode !== undefined && Object.keys(patch).every((key) => key === 'approvalMode')) {
      deps.assertOpen();
      validateApprovalMode(approvalMode);
      const operation = deps.activity.operation(sessionId);
      const change = async () => {
        deps.assertUserManagedSession(await deps.requireSession(sessionId));
        deps.assertOpen();
        if (operation) {
          const run = deps.activity.run(operation.id);
          if (!run || run.compacting || run.signal.aborted || deps.activity.isInterrupting(sessionId)) {
            throw new AgentServiceError('SESSION_BUSY', '当前会话暂不能调整工具审批，请稍后重试', 409);
          }
        }
        return saveSessionPatch(sessionId, { approvalMode });
      };
      // 运行中只改档位，不领取待审批调用。重启后只有持久审批时，仍与续跑和取消互斥。
      if (operation?.kind === 'run') {
        return deps.activity.track(change());
      }
      const session = await deps.activity.reserve(sessionId, { id: randomUUID(), kind: 'extension' }, change);
      await deps.drainPendingWakes(sessionId);
      return session;
    }
    return deps.runWhileSessionIdle(sessionId, () => {
      if (patch.title !== undefined && !patch.title.trim()) {
        throw new AgentServiceError('INVALID_TITLE', '会话标题不能为空');
      }
      validateApprovalMode(patch.approvalMode);
      return saveSessionPatch(sessionId, patch);
    });
  }

  function forkIdentity(source: SessionRecord<TState>, request: ForkSessionRequest) {
    const kind = request.kind ?? 'side';
    const nextDepth = (source.side?.depth ?? 0) + 1;
    if (kind === 'side' && nextDepth > MAX_SIDE_SESSION_DEPTH) {
      throw new AgentServiceError(
        'SIDE_DEPTH_LIMIT',
        `侧边对话最多支持 ${MAX_SIDE_SESSION_DEPTH + 1} 层（最多连续切 ${MAX_SIDE_SESSION_DEPTH} 次侧边对话）`,
        409
      );
    }

    const newSessionId = request.id ?? `session-${randomUUID()}`;
    const baseTitle = (source.title || source.id).trim();
    const defaultTitle = kind === 'side' ? `侧边 · ${baseTitle}` : `分支 · ${baseTitle}`;
    const title = (request.title?.trim() || defaultTitle).slice(0, 80);
    if (!SESSION_ID_PATTERN.test(newSessionId) || !title) {
      throw new AgentServiceError('INVALID_SESSION', '会话 ID 或标题无效');
    }
    return { kind, nextDepth, newSessionId, title };
  }

  function copyBranch(source: SessionRecord<TState>, sourcePath: InternalMessage[], newSessionId: string) {
    const safePath = trimToSafeBranchPrefix(sourcePath);
    const idMap = new Map<string, string>();
    const clonedMessages: InternalMessage[] = [];
    let parentId: string | null = null;
    for (const msg of safePath) {
      const clonedId = randomUUID();
      idMap.set(msg.id, clonedId);
      clonedMessages.push({
        id: clonedId,
        parentId,
        sessionId: newSessionId,
        role: msg.role,
        content: structuredClone(msg.content),
        createdAt: msg.createdAt,
        ...(msg.model !== undefined ? { model: msg.model } : {}),
        ...(msg.protocol !== undefined ? { protocol: msg.protocol } : {}),
        ...(msg.usage !== undefined ? { usage: structuredClone(msg.usage) } : {}),
        ...(msg.contextMeasurement !== undefined
          ? { contextMeasurement: structuredClone(msg.contextMeasurement) }
          : {}),
        ...(msg.modelOutcome !== undefined ? { modelOutcome: msg.modelOutcome } : {}),
        ...(msg.reference !== undefined ? { reference: structuredClone(msg.reference) } : {}),
        ...(msg.branchSummary !== undefined ? { branchSummary: structuredClone(msg.branchSummary) } : {}),
      });
      parentId = clonedId;
    }

    const mappedSummaryUntilId =
      source.contextSummary && source.contextSummaryUntilId ? (idMap.get(source.contextSummaryUntilId) ?? null) : null;
    const sourceLeafMessageId = safePath.at(-1)?.id ?? null;
    const forkBoundaryMessageId = clonedMessages.at(-1)?.id ?? null;
    return { clonedMessages, mappedSummaryUntilId, sourceLeafMessageId, forkBoundaryMessageId };
  }

  /**
   * 从源会话的当前分支（或指定节点）分叉出一个新的用户会话。
   * 支持在源会话运行中安全分叉：自动截掉末尾未闭合的 tool_call，不占用源会话运行锁。
   * kind = 'side' 时受最大三层深度限制（根 0 → 侧边 1 → 侧边 2）。
   */
  async function forkSession(
    sourceSessionId: string,
    request: ForkSessionRequest = {}
  ): Promise<ForkSessionResult<TState>> {
    deps.assertOpen();
    const repo = deps.config.repo;
    if (!repo.createForkedSession) {
      throw new AgentServiceError('FORK_UNSUPPORTED', '当前会话存储不支持分叉会话', 501);
    }
    const source = await deps.requireSession(sourceSessionId);
    deps.assertUserManagedSession(source);

    const { kind, nextDepth, newSessionId, title } = forkIdentity(source, request);
    const sourcePath =
      request.leafMessageId !== undefined
        ? buildPathToMessage(await repo.getAllSessionMessages(sourceSessionId), request.leafMessageId)
        : await repo.getActiveBranchMessages(sourceSessionId);
    if (!sourcePath) {
      throw new AgentServiceError('BRANCH_TARGET_NOT_FOUND', `分叉起点节点不存在：${request.leafMessageId}`, 404);
    }

    const { clonedMessages, mappedSummaryUntilId, sourceLeafMessageId, forkBoundaryMessageId } = copyBranch(
      source,
      sourcePath,
      newSessionId
    );
    const side =
      kind === 'side'
        ? {
            parentSessionId: source.id,
            rootSessionId: source.side?.rootSessionId ?? source.id,
            depth: nextDepth,
            sourceLeafMessageId,
            forkBoundaryMessageId,
          }
        : undefined;
    return deps.activity.reserve(newSessionId, { id: randomUUID(), kind: 'extension' }, async () => {
      if (await repo.getSession(newSessionId)) {
        throw new AgentServiceError('SESSION_EXISTS', '会话已存在', 409);
      }
      const created = await repo.createForkedSession!({
        sessionId: newSessionId,
        title,
        domainState: structuredClone(source.domainState),
        systemPrompt: source.systemPrompt ?? null,
        autoApprovedTools: [...(source.autoApprovedTools ?? [])],
        approvalMode: source.approvalMode ?? 'default',
        contextSummary: mappedSummaryUntilId ? (source.contextSummary ?? null) : null,
        contextSummaryUntilId: mappedSummaryUntilId,
        side,
        messages: clonedMessages,
      });
      deps.config.onSessionCreated?.(newSessionId);
      await deps.publish(newSessionId, { type: 'session_created', sessionId: newSessionId, session: created });
      return { session: created, forkedMessageCount: clonedMessages.length };
    });
  }

  function collectSideDescendants(sessions: readonly SessionRecord<TState>[], rootId: string): SessionRecord<TState>[] {
    const descendants: SessionRecord<TState>[] = [];
    const queue = [rootId];
    const seen = new Set<string>([rootId]);
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      for (const candidate of sessions) {
        if (candidate.side?.parentSessionId === parentId && !seen.has(candidate.id)) {
          seen.add(candidate.id);
          descendants.push(candidate);
          queue.push(candidate.id);
        }
      }
    }
    return descendants.sort((a, b) => (b.side?.depth ?? 0) - (a.side?.depth ?? 0));
  }

  async function removeSessionRecord(sessionId: string): Promise<void> {
    deps.compactionSummaries.invalidate(sessionId);
    deps.taskWakes.deleteSession(sessionId);
    deps.activity.forgetSession(sessionId);
    deps.invalidateEstimate(sessionId);
    deps.taskManager.cancelSessionTasks(sessionId);
    await deps.config.repo.deleteSession(sessionId);
    deps.config.onSessionDeleted?.(sessionId);
    await deps.publish(sessionId, { type: 'session_deleted', sessionId });
  }

  async function deleteSession(sessionId: string): Promise<void> {
    return deps.mutateSession(sessionId, async () => {
      if (deps.activity.isManagedChild(sessionId)) {
        throw new AgentServiceError('SESSION_BUSY', '子代理正在提交结果', 409);
      }
      const allSessions = await deps.config.repo.listSessions();
      const sideDescendants = collectSideDescendants(allSessions, sessionId);
      const targetIds = new Set([sessionId, ...sideDescendants.map((item) => item.id)]);
      if (allSessions.some((candidate) => candidate.subagent && targetIds.has(candidate.subagent.parentSessionId))) {
        throw new AgentServiceError('SESSION_HAS_CHILDREN', '请先删除此会话的子代理会话', 409);
      }
      // 先校验并按深度从深到浅级联删除所有附属侧边会话，避免留下孤儿记录。
      for (const child of sideDescendants) {
        await deps.requireAvailableSession(child.id);
        if (deps.activity.isBusy(child.id)) {
          throw new AgentServiceError('SESSION_BUSY', '该会话下仍有正在运行的侧边对话，请先停止后再删除', 409);
        }
      }
      for (const child of sideDescendants) {
        await deps.activity.reserve(child.id, { id: randomUUID(), kind: 'extension' }, async () => {
          await removeSessionRecord(child.id);
        });
      }
      await removeSessionRecord(sessionId);
    });
  }

  async function switchBranch(
    sessionId: string,
    leafMessageId: string | null,
    options?: SwitchBranchOptions,
    runtime?: { signal?: AbortSignal }
  ): Promise<SwitchBranchResult> {
    return deps.runWhileSessionIdle(sessionId, async () => {
      const session = await deps.requireSession(sessionId);
      const allMessages = await deps.config.repo.getAllSessionMessages(sessionId);
      const check = validateBranchTarget(allMessages, leafMessageId);
      if (!check.ok) {
        throw new AgentServiceError(check.code, check.message, check.status);
      }

      if (!options?.summarize) {
        await commitBranchLeaf(sessionId, leafMessageId);
        return { leafMessageId };
      }

      const { commonAncestorId, abandoned } = collectAbandonedBranchMessages(
        allMessages,
        session.activeLeafId,
        leafMessageId
      );
      if (abandoned.length === 0) {
        await commitBranchLeaf(sessionId, leafMessageId);
        return { leafMessageId, summarizedCount: 0 };
      }

      const { summarize: _summarize, customInstructions, ...selection } = options;
      const summary = await generateBranchSummary({
        messages: abandoned,
        selection,
        customInstructions,
        policy: deps.config.runtime.contextPolicy,
        timeoutMs: deps.compactionSummaries.timeouts.manualMs,
        signal: runtime?.signal,
        resolveModel: deps.config.resolveModel,
        shutdown: deps.shutdown,
      });

      deps.compactionSummaries.invalidate(sessionId);
      await deps.config.repo.switchBranchLeaf(sessionId, leafMessageId);
      const summaryMessage = await deps.config.repo.appendMessage({
        id: randomUUID(),
        sessionId,
        parentId: leafMessageId,
        role: 'user',
        content: [{ type: 'text', text: summary }],
        createdAt: Date.now(),
        reference: { source: 'branch_summary' },
        branchSummary: {
          fromLeafId: session.activeLeafId,
          commonAncestorId,
          messageCount: abandoned.length,
        },
      });
      await deps.publish(sessionId, { type: 'message_committed', message: summaryMessage });
      await deps.publish(sessionId, { type: 'branch_switched', sessionId, leafMessageId: summaryMessage.id });
      return {
        leafMessageId: summaryMessage.id,
        summaryMessage,
        summarizedCount: abandoned.length,
      };
    });
  }

  async function getSubagentParent(
    sessionId: string,
    runId: string
  ): Promise<{ signal: AbortSignal; rootSessionId: string; depth: number }> {
    deps.assertOpen();
    if (!deps.config.subagentPolicy) {
      throw new AgentServiceError('SUBAGENTS_DISABLED', '当前宿主未启用子代理');
    }
    const session = await deps.requireSession(sessionId);
    if (session.subagent && deps.config.subagentPolicy.allowDelegation === false) {
      throw new AgentServiceError('DELEGATION_DISABLED', '当前子代理配置禁止继续委派', 403);
    }
    const depth = (session.subagent?.depth ?? 0) + 1;
    if (depth > (deps.config.subagentPolicy.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH)) {
      throw new AgentServiceError('SUBAGENT_DEPTH_LIMIT', '子代理已达到最大委派深度', 409);
    }
    const run = deps.activity.run(runId);
    if (!run || run.sessionId !== sessionId) {
      throw new AgentServiceError('RUN_NOT_ACTIVE', '父会话当前未运行', 409);
    }
    run.signal.throwIfAborted();
    return { signal: run.signal, rootSessionId: session.subagent?.rootSessionId ?? sessionId, depth };
  }

  async function runSubagent(
    parentSessionId: string,
    parentRunId: string,
    task: { title: string; instruction: string },
    signal: AbortSignal,
    onCreated: (sessionId: string) => void
  ): Promise<{ sessionId: string; text: string }> {
    signal.throwIfAborted();
    const { rootSessionId, depth } = await getSubagentParent(parentSessionId, parentRunId);
    const policy = deps.config.subagentPolicy!;
    const ancestorApproval = deps.activity.run(parentRunId)?.inheritedApproval;
    const parentApproval = await policy.getParentApproval?.(parentSessionId);
    const parentIsStrict = (await deps.requireSession(parentSessionId)).approvalMode === 'always_ask';
    const inheritedApproval: SubagentApproval<TState> = async (tool, input, ctx) =>
      parentIsStrict ||
      (await ancestorApproval?.(tool, input, ctx)) === true ||
      (await parentApproval?.(tool, input, ctx)) === true;
    const parentRun = deps.activity.run(parentRunId)!;
    const parentAccess = await policy.getParentAccess?.(parentSessionId);
    const inheritedAccess: SubagentAccess<TState> = (tool) => parentRun.inheritedAccess?.(tool) ?? parentAccess?.(tool);
    // 审批等待期间目录可能已热更新；以启动时工具重新校验，且将限制传给所有后代。
    for (const tool of policy.tools) {
      const blocked = inheritedAccess(tool);
      if (blocked) {
        throw new AgentServiceError('SUBAGENT_TOOL_FORBIDDEN', blocked, 403);
      }
    }
    const selection = policy.model ?? deps.activity.lastModel(rootSessionId) ?? {};
    return runSubagentSession({ sessionId: parentSessionId, rootSessionId, depth }, task, signal, onCreated, {
      repo: deps.config.repo as SubagentSessionRepository<TState>,
      createInitialState: deps.config.createInitialState,
      resolveModel: deps.config.resolveModel,
      policy,
      selection,
      activate: (sessionId) => deps.activity.activateChild(sessionId),
      deactivate: (sessionId) => {
        deps.activity.deactivateChild(sessionId);
        deps.taskWakes.deleteSession(sessionId);
      },
      created: async (session) => {
        deps.config.onSessionCreated?.(session.id);
        await deps.publish(session.id, { type: 'session_created', sessionId: session.id, session });
      },
      launch: async (sessionId, request, target) =>
        await deps.launchSubagentRun(sessionId, request, {
          signal,
          inheritedApproval,
          inheritedAccess,
          target,
          rootRunId: parentRun.rootRunId,
        }),
    });
  }

  return {
    createSession,
    updateSession,
    saveSessionPatch,
    forkSession,
    deleteSession,
    switchBranch,
    getSubagentParent,
    runSubagent,
  };
}

export type SessionTreeService<TState> = ReturnType<typeof createSessionTreeService<TState>>;
