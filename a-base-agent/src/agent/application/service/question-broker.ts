import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentEvent, PendingQuestion, QuestionAnswer, UserQuestion } from '#agent/protocol/types.ts';
import { AgentServiceError } from './service-error.ts';

const answerSchema = z.union([
  z.strictObject({ skip: z.literal(true) }),
  z.strictObject({
    selected: z.array(z.number().int().nonnegative()).max(6).optional(),
    text: z.string().trim().min(1).max(2000).optional(),
  }),
]);

type QuestionEvent = Extract<AgentEvent, { type: 'question_requested' | 'question_resolved' }>;
type Resolution = { outcome: 'answered'; text: string } | { outcome: 'skipped' | 'timed_out' | 'cancelled' };
interface Entry {
  pending: PendingQuestion;
  settle: (resolution: Resolution) => void;
}

/** 等待由运行持有，与浏览器连接无关。提交、到期与取消在同一个同步入口领取问题。 */
export class QuestionBroker {
  private readonly entries = new Map<string, Entry>();

  getPending(runId: string): PendingQuestion | null {
    const entry = this.entries.get(runId);
    return entry ? structuredClone(entry.pending) : null;
  }

  async request(
    runId: string,
    toolCallId: string,
    question: UserQuestion,
    timeoutMs: number,
    signal: AbortSignal,
    emit: (event: QuestionEvent) => void | Promise<void>
  ): Promise<string | undefined> {
    signal.throwIfAborted();
    if (this.entries.has(runId)) {
      throw new Error('A run already has a pending question');
    }
    const questionId = randomUUID();
    const pending = { ...structuredClone(question), runId, toolCallId, questionId, expiresAt: Date.now() + timeoutMs };
    let resolve!: (result: Resolution) => void;
    const promise = new Promise<Resolution>((done) => {
      resolve = done;
    });
    const settle = (resolution: Resolution) => {
      if (this.entries.get(runId)?.pending !== pending) {
        return;
      }
      this.entries.delete(runId);
      resolve(resolution);
    };
    const cancel = () => settle({ outcome: 'cancelled' });
    const timer = setTimeout(() => settle({ outcome: 'timed_out' }), timeoutMs);
    signal.addEventListener('abort', cancel, { once: true });
    this.entries.set(runId, { pending, settle });
    try {
      await emit({ type: 'question_requested', runId, pendingQuestion: structuredClone(pending) });
      const result = await promise;
      await emit({ type: 'question_resolved', runId, questionId, outcome: result.outcome });
      if (result.outcome === 'cancelled') {
        throw signal.reason;
      }
      return result.outcome === 'answered' ? result.text : undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (this.entries.get(runId)?.pending === pending) {
        this.entries.delete(runId);
      }
    }
  }

  answer(runId: string, questionId: string, answer: QuestionAnswer): void {
    const entry = this.entries.get(runId);
    if (!entry || entry.pending.questionId !== questionId) {
      throw new AgentServiceError('QUESTION_NOT_FOUND', '问题已结束或不存在。', 404);
    }
    const { pending, settle } = entry;
    if (Date.now() >= pending.expiresAt) {
      settle({ outcome: 'timed_out' });
      throw new AgentServiceError('QUESTION_EXPIRED', '回答时间已结束。', 409);
    }
    const parsed = answerSchema.safeParse(answer);
    if (!parsed.success) {
      throw new AgentServiceError('INVALID_ANSWER', '请选择有效选项或填写 1 到 2000 字的回答。');
    }
    if ('skip' in parsed.data) {
      settle({ outcome: 'skipped' });
      return;
    }
    const { selected = [], text } = parsed.data;
    if (new Set(selected).size !== selected.length || selected.some((i) => i >= pending.options.length)) {
      throw new AgentServiceError('INVALID_ANSWER', '所选选项重复或不存在。');
    }
    const values = selected.map((index) => pending.options[index]!.label);
    if (text) {
      values.push(text);
    }
    if (!values.length || (!pending.multiple && values.length !== 1)) {
      throw new AgentServiceError('INVALID_ANSWER', pending.multiple ? '请至少提供一个回答。' : '请提供一个回答。');
    }
    settle({ outcome: 'answered', text: values.join('\n') });
  }
}
