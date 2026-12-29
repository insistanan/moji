/**
 * 后台异步任务常驻元工具：
 * - task_list：列出当前会话的后台任务状态卡片；
 * - task_output：分片 / 尾切读取后台任务缓冲区输出，支持可选短暂等待完成；
 * - task_cancel：主动中止运行中的后台任务。
 */
import { z } from 'zod';
import { BACKGROUND_TASK_STATUSES, type ToolDefinition } from '#agent/protocol/types.ts';
import { defineTool } from '#agent/tools/define-tool.ts';
import { META_CATALOG, READ_ONLY_META } from './presets.ts';

export function createBackgroundTaskMetaTools<TState = unknown>(): ToolDefinition<any, TState>[] {
  const taskListTool = defineTool<any, TState>({
    name: 'task_list',
    description:
      'List background tasks for the current session (including running, completed, failed, and cancelled tasks).',
    schema: z.object({
      status: z.enum(BACKGROUND_TASK_STATUSES).optional(),
    }),
    ...READ_ONLY_META,
    catalog: META_CATALOG,
    execute(input, ctx) {
      const tasks = ctx.tasks.list(input.status ? { status: input.status } : undefined);
      return ctx.result.json({
        count: tasks.length,
        tasks: tasks.map((t) => ({
          id: t.id,
          title: t.title,
          kind: t.kind,
          status: t.status,
          toolName: t.toolName,
          wakeOnComplete: t.wakeOnComplete,
          progressMessage: t.progressMessage,
          outputLength: t.outputLength,
          resultText: t.resultText,
          error: t.error,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          endedAt: t.endedAt,
        })),
      });
    },
  });

  const taskOutputTool = defineTool<any, TState>({
    name: 'task_output',
    description:
      'Read buffered output and result metadata of a background task in this session. Supports incremental offset/limit, tailChars, and optional brief waitMs.',
    schema: z.object({
      taskId: z.string().min(1).describe('Background task ID returned when spawning the task'),
      offset: z.number().int().min(0).optional().describe('Logical character offset to read from'),
      limit: z.number().int().min(1).max(50_000).optional().describe('Maximum output characters to return'),
      tailChars: z.number().int().min(1).max(50_000).optional().describe('Read the trailing N characters'),
      waitMs: z.number().int().min(0).max(30_000).optional().describe('Optional wait duration in ms before reading'),
    }),
    ...READ_ONLY_META,
    catalog: META_CATALOG,
    async execute(input, ctx) {
      if (input.waitMs && input.waitMs > 0) {
        await ctx.tasks.wait(input.taskId, input.waitMs, ctx.signal);
      }
      const slice = ctx.tasks.getOutput(input.taskId, {
        offset: input.offset,
        limit: input.limit,
        tailChars: input.tailChars,
      });
      if (!slice) {
        return ctx.result.error(`Background task "${input.taskId}" not found in this session.`);
      }
      return ctx.result.json({
        task: slice.task,
        offset: slice.offset,
        nextOffset: slice.nextOffset,
        totalBufferedChars: slice.totalBufferedChars,
        hasMore: slice.hasMore,
        truncatedHead: slice.truncatedHead,
        content: slice.content,
      });
    },
  });

  const taskCancelTool = defineTool<any, TState>({
    name: 'task_cancel',
    description: 'Cancel a running background task in the current session.',
    schema: z.object({
      taskId: z.string().min(1).describe('Background task ID to cancel'),
      reason: z.string().max(500).optional().describe('Optional cancellation reason'),
    }),
    concurrencySafe: false,
    requiresApproval: false,
    catalog: META_CATALOG,
    execute(input, ctx) {
      const existing = ctx.tasks.get(input.taskId);
      if (!existing) {
        return ctx.result.error(`Background task "${input.taskId}" not found in this session.`);
      }
      const cancelled = ctx.tasks.cancel(input.taskId, input.reason);
      const updated = ctx.tasks.get(input.taskId) ?? existing;
      return ctx.result.json({
        taskId: input.taskId,
        cancelled,
        status: updated.status,
        ...(cancelled ? {} : { message: `Task is already in terminal status "${updated.status}".` }),
      });
    },
  });

  return [taskListTool, taskOutputTool, taskCancelTool];
}
