import { z } from 'zod';
import { defineTool } from '#agent/tools/define-tool.ts';
import type { AgentService } from '#agent/application/service/agent-service.ts';
import { DEFAULT_SUBAGENT_ROOT_CONCURRENCY, SUBAGENT_TASK_KIND, SUBAGENT_TOOL_NAME } from './policy.ts';
import { META_CATALOG } from '#agent/governance/meta-tools/presets.ts';

export function createSpawnSubagentTool<TState>(
  getService: () => Pick<AgentService<TState>, 'getSubagentParent' | 'getTaskManager' | 'runSubagent'>,
  options: { maxConcurrentPerParent?: number; maxConcurrentPerRoot?: number; timeoutMs?: number }
) {
  const maxConcurrent = options.maxConcurrentPerParent ?? 3;
  const maxRootConcurrent = options.maxConcurrentPerRoot ?? DEFAULT_SUBAGENT_ROOT_CONCURRENCY;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (
    !Number.isSafeInteger(maxConcurrent) ||
    maxConcurrent < 1 ||
    !Number.isSafeInteger(maxRootConcurrent) ||
    maxRootConcurrent < 1 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  ) {
    throw new Error('Invalid subagent task limits');
  }

  const schema = z.object({
    title: z.string().trim().min(1).max(120),
    instruction: z.string().trim().min(1).max(12_000),
  });
  return defineTool<typeof schema, TState>({
    name: SUBAGENT_TOOL_NAME,
    description:
      'Delegate a self-contained read-only task to a subagent. Returns a background task ID immediately. The result is delivered when ready.',
    schema,
    catalog: META_CATALOG,
    async execute(input, ctx) {
      const service = getService();
      const { signal: parentSignal, rootSessionId } = await service.getSubagentParent(ctx.sessionId, ctx.runId);
      const manager = service.getTaskManager();
      if (manager.countActiveRunners(ctx.sessionId, SUBAGENT_TASK_KIND) >= maxConcurrent) {
        return ctx.result.error(`Subagent concurrency limit reached (${maxConcurrent})`);
      }
      if (manager.countActiveRunnersInGroup(rootSessionId, SUBAGENT_TASK_KIND) >= maxRootConcurrent) {
        return ctx.result.error(`Subagent root concurrency limit reached (${maxRootConcurrent})`);
      }
      const task = ctx.tasks.spawn(
        {
          kind: SUBAGENT_TASK_KIND,
          title: input.title,
          timeoutMs,
          wakeOnComplete: 'always',
        },
        async ({ signal, emitProgress, appendOutput }) => {
          parentSignal.throwIfAborted();
          const result = await service.runSubagent(ctx.sessionId, ctx.runId, input, signal, (sessionId) => {
            emitProgress('Subagent session started', { sessionId });
          });
          const resultLimit = 12_000;
          const truncated = result.text.length > resultLimit;
          const text = truncated ? `${result.text.slice(0, resultLimit - 1)}…` : result.text;
          appendOutput(text);
          return { summary: text, data: { sessionId: result.sessionId, ...(truncated ? { truncated } : {}) } };
        }
      );
      const cancel = () => {
        ctx.tasks.cancel(task.taskId, 'Parent run cancelled');
      };
      if (parentSignal.aborted) {
        cancel();
      } else {
        parentSignal.addEventListener('abort', cancel, { once: true });
      }
      void task.completion.then(() => parentSignal.removeEventListener('abort', cancel));
      return ctx.result.json({ taskId: task.taskId, status: task.status });
    },
  });
}
