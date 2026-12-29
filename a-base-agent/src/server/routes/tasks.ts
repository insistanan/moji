/**
 * 后台异步任务路由：查询与管理当前会话的后台任务及其分片输出。
 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import { BACKGROUND_TASK_STATUSES, type AgentService } from '#agent/index.ts';
import { asyncRoute } from './helpers.ts';

/** 后台任务不存在时的统一响应：列出、读取输出与取消三处共用同一文案。 */
function taskNotFound(res: Response): void {
  res.status(404).json({ code: 'TASK_NOT_FOUND', error: 'Background task not found' });
}

export function createTasksRouter<TState>(service: AgentService<TState>): Router {
  const router = Router();

  router.get(
    '/api/sessions/:id/tasks',
    asyncRoute(async (req, res) => {
      const query = z
        .object({
          status: z.enum(BACKGROUND_TASK_STATUSES).optional(),
        })
        .parse(req.query);
      res.json({ tasks: await service.listBackgroundTasks(req.params.id, query) });
    })
  );
  router.get(
    '/api/sessions/:id/tasks/:taskId',
    asyncRoute(async (req, res) => {
      const query = z
        .object({
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(50_000).optional(),
          tailChars: z.coerce.number().int().min(1).max(50_000).optional(),
        })
        .parse(req.query);
      const slice = await service.getBackgroundTaskOutput(req.params.id, req.params.taskId, query);
      if (!slice) {
        taskNotFound(res);
        return;
      }
      res.json(slice);
    })
  );
  router.post(
    '/api/sessions/:id/tasks/:taskId/cancel',
    asyncRoute(async (req, res) => {
      const body = z.object({ reason: z.string().max(500).optional() }).parse(req.body ?? {});
      const before = await service.getBackgroundTask(req.params.id, req.params.taskId);
      if (!before) {
        taskNotFound(res);
        return;
      }
      const cancelled = await service.cancelBackgroundTask(req.params.id, req.params.taskId, body.reason);
      const task =
        (await service.getBackgroundTask(req.params.id, req.params.taskId)) ??
        (cancelled ? { ...before, status: 'cancelled', error: body.reason?.trim() || 'Cancelled by request' } : before);
      res.json({ ok: true, taskId: req.params.taskId, cancelled, task });
    })
  );

  return router;
}
