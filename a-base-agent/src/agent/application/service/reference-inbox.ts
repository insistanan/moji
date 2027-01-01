import { randomUUID } from 'node:crypto';
import type {
  AppendReferencesRequest,
  AppendReferencesResult,
  InternalMessage,
  ReferenceData,
  ReferenceInboxSummary,
  SessionRecord,
  StartRunRequest,
} from '#agent/protocol/types.ts';
import {
  applyContextWindow,
  estimateBranchTokens,
  extractMessageText,
  projectModelHistory,
} from '#agent/runtime/context/context-window.ts';
import { userContentBlocks } from '#agent/runtime/context/message-media.ts';
import { estimateReferenceTokens } from '#agent/runtime/context/reference-projection.ts';
import type { ConsumeReferenceInboxRequest } from '#agent/runtime/loop/runtime-config.ts';
import { prepareReferenceBatch, referenceIdentity, type ResolvedReferenceLimits } from './references.ts';
import {
  ReferenceInboxRepositoryError,
  type CommitReferenceInboxRequest,
  type CommitReferenceInboxResult,
  type CommittedMessageBatch,
  type SessionRepository,
} from '#agent/storage/session-repository.ts';
import { AgentServiceError } from './service-error.ts';

const MAX_ANCHOR_ID_CHARS = 256;

function invalid(message: string): AgentServiceError {
  return new AgentServiceError('INVALID_REFERENCES', message, 400);
}

function mapRepositoryError(error: unknown): never {
  if (!(error instanceof ReferenceInboxRepositoryError)) {
    throw error;
  }
  const statuses = {
    REFERENCE_ANCHOR_NOT_FOUND: 404,
    REFERENCE_ANCHOR_STALE: 409,
    REFERENCE_RUN_MISMATCH: 409,
    REFERENCE_CONFLICT: 409,
    REFERENCE_INBOX_FULL: 409,
  } as const;
  throw new AgentServiceError(error.code, error.message, statuses[error.code]);
}

function readId(value: unknown, name: string, required: boolean): string | undefined {
  if (value === undefined && !required) {
    return undefined;
  }
  const id = typeof value === 'string' ? value.trim() : undefined;
  if (!id || id.length > MAX_ANCHOR_ID_CHARS || /[\p{Cc}\p{Cs}]/u.test(id)) {
    throw invalid(`${name} 必须是有效的非空字符串`);
  }
  return id;
}

function effectiveReferences(messages: InternalMessage[]): Array<{ source: string; key: string; text: string }> {
  return messages.flatMap((message) =>
    message.reference?.key
      ? [{ source: message.reference.source, key: message.reference.key, text: extractMessageText(message) }]
      : []
  );
}

export interface ReferenceInbox<TState> {
  readonly supported: boolean;
  prepareStart(request: StartRunRequest): ReferenceData[];
  selectStart(
    session: SessionRecord<TState>,
    references: ReferenceData[],
    request: StartRunRequest
  ): Promise<ReferenceData[]>;
  append(session: SessionRecord<TState>, request: AppendReferencesRequest): Promise<AppendReferencesResult>;
  consume(request: ConsumeReferenceInboxRequest<TState>): Promise<CommittedMessageBatch<TState> | null>;
  /** 诊断聚合：数量、等待时长与未投递原因，不包含资料正文。 */
  summary(sessionId: string): Promise<ReferenceInboxSummary>;
}

export function createReferenceInbox<TState>(
  repo: SessionRepository<TState>,
  limits: ResolvedReferenceLimits,
  maxHistoryTokens = Number.MAX_SAFE_INTEGER
): ReferenceInbox<TState> {
  const inbox =
    repo.enqueueReferenceInbox && repo.listPendingReferenceInbox && repo.commitReferenceInbox
      ? {
          enqueue: repo.enqueueReferenceInbox.bind(repo),
          list: repo.listPendingReferenceInbox.bind(repo),
          commit: repo.commitReferenceInbox.bind(repo),
        }
      : undefined;

  function requireStorage() {
    if (!inbox) {
      throw new AgentServiceError('REFERENCE_STORAGE_UNSUPPORTED', '当前会话仓储不支持持久参考资料收件箱', 501);
    }
    return inbox;
  }

  return {
    supported: inbox !== undefined,
    prepareStart(request) {
      if (request.references === undefined) {
        return [];
      }
      const { references } = prepareReferenceBatch(request.references, limits, 'start');
      if (references.length && request.existingUserMessageId) {
        throw new AgentServiceError('REFERENCES_WITH_RETRY', '原地重试不能同时提交 references', 400);
      }
      if (references.length && !inbox && !repo.commitMessageBatchWithEvents) {
        throw new AgentServiceError('REFERENCE_STORAGE_UNSUPPORTED', '当前会话仓储不支持参考资料的原子持久化提交', 501);
      }
      return references;
    },

    async selectStart(session, references, request) {
      if (!session.activeLeafId || !references.some((item) => item.key)) {
        return references;
      }
      const history = projectModelHistory(await repo.getActiveBranchMessages(session.id));
      history.push({
        id: randomUUID(),
        parentId: session.activeLeafId,
        sessionId: session.id,
        role: 'user',
        content: userContentBlocks(request.input?.trim() ?? '', request.attachments),
        createdAt: Date.now(),
      });
      // 新资料可能把本可复用的旧回合挤出窗口。每次只会增加要提交的条目，直到窗口稳定。
      const costs = references.map((item) => estimateReferenceTokens(item.text));
      let reserved = 0;
      for (;;) {
        const windowed = applyContextWindow({
          messages: history,
          maxHistoryTokens: maxHistoryTokens - reserved,
          summary: session.contextSummary,
          summaryUntilId: session.contextSummaryUntilId,
        });
        const known = new Map(
          effectiveReferences(windowed.messages).map((item) => [referenceIdentity(item), item.text])
        );
        let tokens = 0;
        const selected = references.filter((item, index) => {
          if (known.has(referenceIdentity(item))) {
            return false;
          }
          tokens += costs[index]!;
          return true;
        });
        if (
          tokens > reserved &&
          selected.length < references.length &&
          windowed.estimatedTokens + tokens > maxHistoryTokens
        ) {
          reserved = tokens;
          continue;
        }
        for (const item of references) {
          const prior = known.get(referenceIdentity(item));
          if (prior !== undefined && prior !== item.text) {
            throw new AgentServiceError('REFERENCE_CONFLICT', '同一来源和 key 已存在不同正文', 409);
          }
        }
        return selected;
      }
    },

    async append(session, request) {
      const sessionId = session.id;
      const storage = requireStorage();
      if (typeof request !== 'object' || request === null || Array.isArray(request)) {
        throw invalid('追加参考资料请求必须是对象');
      }
      const anchorMessageId = readId(request.anchorMessageId, 'anchorMessageId', true)!;
      const sourceRunId = readId(request.runId, 'runId', false);
      const prepared = prepareReferenceBatch(request.references, limits, 'append');
      const branch = prepared.references.some((item) => item.key) ? await repo.getActiveBranchMessages(sessionId) : [];
      const windowed = applyContextWindow({
        messages: projectModelHistory(branch),
        maxHistoryTokens,
        summary: session.contextSummary,
        summaryUntilId: session.contextSummaryUntilId,
      });
      const now = Date.now();
      try {
        const result = await storage.enqueue({
          sessionId,
          anchorMessageId,
          ...(sourceRunId !== undefined ? { sourceRunId } : {}),
          maxPendingItems: limits.maxPendingItems,
          effectiveReferences: effectiveReferences(windowed.messages),
          items: prepared.references.map((reference) => ({
            id: randomUUID(),
            ...reference,
            createdAt: now,
            expiresAt: now + limits.maxPendingAgeMs,
          })),
        });
        return { queued: result.queued, duplicates: result.duplicates + prepared.duplicates };
      } catch (error) {
        return mapRepositoryError(error);
      }
    },

    async consume(request) {
      const storage = requireStorage();
      const pending = await storage.list(request.sessionId, Date.now());
      const trailing = request.trailingMessages;
      if (!pending.length) {
        if (!trailing.some((message) => message.reference)) {
          return null;
        }
        if (repo.commitMessageBatchWithEvents) {
          request.signal.throwIfAborted();
          return repo.commitMessageBatchWithEvents(trailing);
        }
      }
      const session = await repo.getSession(request.sessionId);
      if (!session) {
        throw new AgentServiceError('SESSION_NOT_FOUND', '会话不存在', 404);
      }

      // 先给即将提交的真实输入和显式资料留位，再按与模型相同的摘要和裁剪边界决定可选资料。
      const branch = await repo.getActiveBranchMessages(request.sessionId);
      const inputs = trailing.map((message) => ({ parentId: null, ...message }));
      const windowed = applyContextWindow({
        messages: [...projectModelHistory(branch), ...inputs],
        maxHistoryTokens,
        summary: session.contextSummary,
        summaryUntilId: session.contextSummaryUntilId,
      });
      const identities = new Map(
        effectiveReferences(windowed.messages).map((reference) => [referenceIdentity(reference), reference.text])
      );
      const explicitTokens = estimateBranchTokens(inputs.filter((message) => message.reference));
      let remaining = Math.min(limits.maxBatchTokens - explicitTokens, maxHistoryTokens - windowed.estimatedTokens);
      if (pending.length && remaining > 0) {
        request.signal.throwIfAborted();
        remaining = Math.min(remaining, await request.availableTokens(session, windowed));
      }
      request.signal.throwIfAborted();
      const now = Date.now();
      const decisions = selectPendingReferences(remaining);
      function selectPendingReferences(budget: number) {
        const decisions: CommitReferenceInboxRequest['decisions'] = [];
        // 历史按时间、写入顺序排序，批次前缀不能晚于它后面的输入。
        const createdAt = trailing[0]?.createdAt ?? now;
        for (const item of pending) {
          // 选模期间过期的资料不占后续额度，事务执行时还会复核有效期。
          if (item.expiresAt <= now) {
            continue;
          }
          const identity = referenceIdentity(item);
          const prior = identity === null ? undefined : identities.get(identity);
          if (prior !== undefined) {
            decisions.push({ itemId: item.id, action: 'skip', reason: prior === item.text ? 'duplicate' : 'conflict' });
            continue;
          }
          if (item.tokenCount > limits.maxItemTokens || item.tokenCount > budget) {
            decisions.push({ itemId: item.id, action: 'skip', reason: 'window_budget' });
            continue;
          }
          if (identity !== null) {
            identities.set(identity, item.text);
          }
          budget -= item.tokenCount;
          decisions.push({ itemId: item.id, action: 'commit', messageId: randomUUID(), createdAt });
        }
        return decisions;
      }

      let result: CommitReferenceInboxResult<TState>;
      try {
        result = await storage.commit({
          sessionId: request.sessionId,
          runId: request.runId,
          now,
          expectedLeafId: session.activeLeafId,
          decisions,
          trailingMessages: trailing,
        });
      } catch (error) {
        return mapRepositoryError(error);
      }
      return result.committed;
    },

    async summary(sessionId) {
      if (!repo.summarizeReferenceInbox) {
        throw new AgentServiceError('REFERENCE_STORAGE_UNSUPPORTED', '当前会话仓储不支持参考资料收件箱统计', 501);
      }
      return repo.summarizeReferenceInbox(sessionId, Date.now());
    },
  };
}
