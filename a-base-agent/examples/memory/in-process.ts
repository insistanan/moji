import {
  createAgentKernel,
  isUserInputMessage,
  type AgentKernelExtension,
  type InMemoryModelEntry,
  type ReferenceData,
} from '#agent/index.ts';

interface RecallHost {
  acceptsSession(sessionId: string): boolean;
  recall(sessionId: string, input: string, signal: AbortSignal): Promise<ReferenceData[]>;
  reportFailure(sessionId: string, messageId: string, error: unknown): void;
}

/** 为每个内核创建独立实例。宿主在 recall 中校验当前权限、筛选可存档资料，并响应取消信号。 */
export function createRecallExtension(host: RecallHost) {
  const jobs = new Map<
    string,
    { sessionId: string; runId?: string; controller: AbortController; done: Promise<void> }
  >();
  let unsubscribe: (() => void) | undefined;

  function cancel(sessionId?: string, runId?: string) {
    for (const job of jobs.values()) {
      if ((!sessionId || job.sessionId === sessionId) && (!runId || job.runId === runId)) {
        job.controller.abort();
      }
    }
  }

  async function drain() {
    await Promise.all([...jobs.values()].map((job) => job.done));
  }

  const extension: AgentKernelExtension<Record<string, unknown>> = {
    id: 'host-reference-recall',
    setup(ctx) {
      function scheduleRecall(sessionId: string, id: string, runId: string | undefined, input: string) {
        if (!input || jobs.has(id)) {
          return;
        }
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        const done = Promise.resolve()
          .then(async () => {
            signal.throwIfAborted();
            const references = await host.recall(sessionId, input, signal);
            signal.throwIfAborted();
            if (references.length && host.acceptsSession(sessionId)) {
              await ctx.appendReferences(sessionId, { anchorMessageId: id, runId, references });
            }
          })
          .catch((error) => {
            if (!controller.signal.aborted || error !== controller.signal.reason) {
              host.reportFailure(sessionId, id, error);
            }
          })
          .finally(() => jobs.delete(id));
        jobs.set(id, { sessionId, runId, controller, done });
      }

      unsubscribe = ctx.events.onAny((event) => {
        const { sessionId } = event;
        if (event.type === 'branch_switched' || event.type === 'session_deleted') {
          cancel(sessionId);
          return;
        }
        if (event.type === 'run_finished' && (event.status === 'failed' || event.status === 'cancelled')) {
          cancel(sessionId, event.runId);
          return;
        }
        if (
          event.type !== 'message_committed' ||
          !isUserInputMessage(event.message) ||
          !host.acceptsSession(sessionId)
        ) {
          return;
        }
        const { id, runId, content } = event.message;
        const input = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
        scheduleRecall(sessionId, id, runId, input);
      });
    },
    async close() {
      unsubscribe?.();
      cancel();
      await drain();
    },
  };
  return { extension, drain };
}

/** 使用宿主提供的真实模型。固定文本和延迟放行仅用于演示，生产接入时替换为已授权的数据源。 */
export async function runReferenceExample(model: InMemoryModelEntry) {
  let sessionId: string;
  const firstInput = '这个项目使用什么数据库？';
  let release!: () => void;
  const afterFirstRun = new Promise<void>((resolve) => {
    release = resolve;
  });
  const failures: unknown[] = [];
  const { extension, drain } = createRecallExtension({
    acceptsSession: (id) => id === sessionId,
    async recall(_id, input) {
      if (input !== firstInput) {
        return [];
      }
      await afterFirstRun;
      return [{ source: 'project', key: 'deploy:v1', text: '服务部署在预发集群。' }];
    },
    reportFailure: (_id, _messageId, error) => failures.push(error),
  });
  const kernel = await createAgentKernel({ profile: 'minimal', models: [model], extensions: [extension] });
  try {
    const { service } = kernel;
    sessionId = (await service.createSession('项目部署')).id;
    const first = await service.startRun(sessionId, {
      modelKey: model.key,
      input: firstInput,
      references: [{ source: 'project', key: 'db:v1', text: '项目使用 PostgreSQL。' }],
    });
    if ((await first.completion).status !== 'completed') {
      throw new Error(`首轮未完成，请检查运行 ${first.runId}`);
    }
    release();
    // 仅示例等到入箱后才发第二问，首轮响应和实际宿主的用户输入都无需等待检索。
    await drain();
    if (failures.length) {
      throw new AggregateError(failures, '后台召回失败');
    }
    const next = await service.startRun(sessionId, { modelKey: model.key, input: '服务部署在哪里？' });
    if ((await next.completion).status !== 'completed') {
      throw new Error(`第二轮未完成，请检查运行 ${next.runId}`);
    }
    const { activeBranch } = await service.getSessionState(sessionId);
    if (!activeBranch.some((message) => message.runId === next.runId && message.reference?.key === 'deploy:v1')) {
      throw new Error('本轮未提交部署资料，请检查收件箱统计');
    }
    return activeBranch;
  } finally {
    release();
    await kernel.close();
  }
}
