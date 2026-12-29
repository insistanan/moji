import { randomUUID } from 'node:crypto';
import type {
  AgentEvent,
  ImageAttachment,
  QueuedSteeringItem,
  SessionRecord,
  SteerRunRequest,
} from '#agent/protocol/types.ts';
import type { RuntimeSteeringMessage } from '#agent/runtime/loop/agent-loop.ts';
import { AgentServiceError } from './service-error.ts';
import { saveAttachments, validateAttachments } from './attachments.ts';
import type { AgentServiceConfig } from './service-config.ts';
import type { ActiveRun, SessionActivity } from './session-activity.ts';

/** 将运行时插话消息投影为对外公开的队列摘要。 */
export function toQueuedSteeringItem(item: RuntimeSteeringMessage): QueuedSteeringItem {
  const attachmentCount = item.attachments?.length ?? 0;
  return {
    id: item.id,
    text: item.text,
    preview: item.text.slice(0, 120) || `[图片 x${attachmentCount}]`,
    createdAt: item.createdAt,
    attachmentCount,
  };
}

/** steering 的窄依赖接口：只读取会话互斥、运行表与发布能力，不依赖 AgentService 具体实现。 */
interface SteeringDeps<TState> {
  config: AgentServiceConfig<TState>;
  activity: Pick<SessionActivity<TState>, 'operation' | 'run' | 'isInterrupting'>;
  assertOpen: () => void;
  assertUserManagedSession: (session: SessionRecord<TState>) => void;
  requireSession: (sessionId: string) => Promise<SessionRecord<TState>>;
  publish: (sessionId: string, event: AgentEvent<TState>) => Promise<void>;
}

/** 运行中实时插话：入队、编辑、撤回与查询，以及活动运行定位。 */
export function createSteeringController<TState>(deps: SteeringDeps<TState>) {
  async function requireSteeringRun(
    sessionId: string,
    expectedRunId?: string
  ): Promise<{ activeRun: ActiveRun<TState>; runId: string }> {
    deps.assertOpen();
    deps.assertUserManagedSession(await deps.requireSession(sessionId));
    return requireCurrentRun(sessionId, expectedRunId);
  }

  /** 在异步预检结束后同步核对运行，调用方可在同一执行栈内占用中断权。 */
  function requireCurrentRun(sessionId: string, expectedRunId?: string) {
    deps.assertOpen();
    const op = deps.activity.operation(sessionId);
    const activeRun = op?.kind === 'run' ? deps.activity.run(op.id) : undefined;
    if (
      !activeRun ||
      activeRun.signal.aborted ||
      deps.activity.isInterrupting(sessionId) ||
      (expectedRunId !== undefined && expectedRunId !== op?.id)
    ) {
      throw new AgentServiceError('NO_ACTIVE_RUN', '目标运行已结束或正在中止', 409);
    }
    return { activeRun, runId: activeRun.draft.runId };
  }

  async function enqueueSteeringItem(
    sessionId: string,
    runId: string,
    activeRun: ActiveRun<TState>,
    text: string,
    attachments: ImageAttachment[] = []
  ): Promise<{ steeringId: string; queuedCount: number }> {
    const steeringId = randomUUID();
    const item: RuntimeSteeringMessage = {
      id: steeringId,
      text,
      attachments,
      createdAt: Date.now(),
    };
    activeRun.steeringQueue.push(item);
    const queuedCount = activeRun.steeringQueue.length;
    await deps.publish(sessionId, {
      type: 'steering_queued',
      runId,
      steeringId,
      preview: toQueuedSteeringItem(item).preview,
      queuedCount,
    });
    return { steeringId, queuedCount };
  }

  /** 运行中实时插话：不中止当前运行，将纠偏消息加入 activeRun 队列并在下一轮推理前持久化注入。 */
  async function steerRun(
    sessionId: string,
    request: SteerRunRequest
  ): Promise<{ ok: true; runId: string; steeringId: string; queuedCount: number }> {
    const { runId } = await requireSteeringRun(sessionId, request.runId);
    const text = request.input?.trim() ?? '';
    const rawAttachments = request.attachments ?? [];
    if (!text && !rawAttachments.length) {
      throw new AgentServiceError('EMPTY_INPUT', '请输入插话内容或附带图片');
    }
    const { blobStore } = deps.config;
    const validated = await validateAttachments(rawAttachments, blobStore);
    const { activeRun } = requireCurrentRun(sessionId, runId);
    const attachments = saveAttachments(validated, blobStore);
    const { steeringId, queuedCount } = await enqueueSteeringItem(sessionId, runId, activeRun, text, attachments);
    return { ok: true, runId, steeringId, queuedCount };
  }

  async function getQueuedSteering(sessionId: string): Promise<{ runId: string | null; items: QueuedSteeringItem[] }> {
    deps.assertUserManagedSession(await deps.requireSession(sessionId));
    const op = deps.activity.operation(sessionId);
    const run = op?.kind === 'run' ? deps.activity.run(op.id) : undefined;
    return { runId: run?.draft.runId ?? null, items: run?.steeringQueue.map(toQueuedSteeringItem) ?? [] };
  }

  async function editQueuedSteering(
    sessionId: string,
    runId: string,
    steeringId: string,
    input: string
  ): Promise<QueuedSteeringItem> {
    const { activeRun } = await requireSteeringRun(sessionId, runId);
    const item = activeRun.steeringQueue.find((queued) => queued.id === steeringId);
    if (!item) {
      throw new AgentServiceError('STEERING_NOT_PENDING', '这条插话已送达或移除', 409);
    }
    const text = input.trim();
    if (!text && !item.attachments?.length) {
      throw new AgentServiceError('EMPTY_INPUT', '请输入插话内容或附带图片');
    }
    item.text = text;
    const updated = toQueuedSteeringItem(item);
    await deps.publish(sessionId, { type: 'steering_updated', runId, steeringId, preview: updated.preview });
    return updated;
  }

  async function removeQueuedSteering(sessionId: string, runId: string, steeringId: string): Promise<void> {
    const { activeRun } = await requireSteeringRun(sessionId, runId);
    const index = activeRun.steeringQueue.findIndex((item) => item.id === steeringId);
    if (index < 0) {
      throw new AgentServiceError('STEERING_NOT_PENDING', '这条插话已送达或移除', 409);
    }
    activeRun.steeringQueue.splice(index, 1);
    await deps.publish(sessionId, { type: 'steering_removed', runId, steeringId });
  }

  return {
    steerRun,
    getQueuedSteering,
    editQueuedSteering,
    removeQueuedSteering,
    requireSteeringRun,
    requireCurrentRun,
  };
}
