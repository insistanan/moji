/**
 * 会话资源路由：创建、查询、更新、删除、分支切换与压缩。
 * 不执行工具循环；所有命令都委托给 AgentService。
 */
import { Router, type Response } from 'express';
import { z } from 'zod';
import type { AgentService } from '#agent/index.ts';
import { asyncRoute } from './helpers.ts';
import {
  appendReferencesSchema,
  runSchema,
  selectionSchema,
  sessionApprovalModeSchema,
  sessionPatchSchema,
  steerSchema,
} from './schemas.ts';

async function withDisconnectAbort<T>(
  res: Response,
  reason: string,
  task: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort(new Error(reason));
    }
  };
  res.on('close', onClose);
  try {
    return await task(controller.signal);
  } finally {
    res.off('close', onClose);
  }
}

export function createSessionsRouter<TState>(service: AgentService<TState>): Router {
  const router = Router();

  router.get(
    '/api/sessions',
    asyncRoute(async (_req, res) => {
      res.json({ sessions: await service.listSessions() });
    })
  );
  router.post(
    '/api/sessions',
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          id: z.string().optional(),
          title: z.string().trim().min(1).optional(),
          approvalMode: sessionApprovalModeSchema,
        })
        .parse(req.body);
      // 未指定标题时使用本地时间生成默认标题
      res.status(201).json({
        session: await service.createSession(body.title ?? `会话 ${new Date().toLocaleTimeString()}`, body.id, {
          ...(body.approvalMode !== undefined ? { approvalMode: body.approvalMode } : {}),
        }),
      });
    })
  );
  router.get(
    '/api/sessions/:id/state',
    asyncRoute(async (req, res) => {
      res.json(await service.getSessionState(req.params.id));
    })
  );
  router.get(
    '/api/sessions/:id/history',
    asyncRoute(async (req, res) => {
      res.json(await service.getSessionHistory(req.params.id));
    })
  );
  router.get(
    '/api/sessions/:id',
    asyncRoute(async (req, res) => {
      res.json(await service.getSnapshot(req.params.id));
    })
  );
  router.patch(
    '/api/sessions/:id',
    asyncRoute(async (req, res) => {
      const patch = sessionPatchSchema.parse(req.body);
      // 空字符串表示清除自定义系统提示词
      if (patch.systemPrompt === '') {
        patch.systemPrompt = null;
      }
      res.json({ session: await service.updateSession(req.params.id, patch) });
    })
  );
  router.delete(
    '/api/sessions/:id',
    asyncRoute(async (req, res) => {
      // 删除前由 AgentService 检查互斥和父子关系，允许最后一个会话被删除。
      await service.deleteSession(req.params.id);
      res.json({ ok: true, deletedSessionId: req.params.id, sessions: await service.listSessions() });
    })
  );
  // 从当前分支或指定节点分叉出独立用户会话（默认创建附属侧边对话，最多三层）
  router.post(
    '/api/sessions/:id/fork',
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          id: z.string().optional(),
          title: z.string().trim().min(1).optional(),
          leafMessageId: z.string().min(1).nullable().optional(),
          kind: z.enum(['side', 'standalone']).optional(),
        })
        .parse(req.body ?? {});
      res.status(201).json(await service.forkSession(req.params.id, body));
    })
  );
  // 切换分支（移动消息树的叶子节点），可选把被离开的旧分支生成摘要挂到目标位置
  router.post(
    '/api/sessions/:id/branch',
    asyncRoute(async (req, res) => {
      const body = selectionSchema
        .extend({
          leafMessageId: z.string().min(1).nullable(),
          summarize: z.boolean().optional(),
          customInstructions: z.string().optional(),
        })
        .parse(req.body);
      const { leafMessageId, ...options } = body;
      const result = await withDisconnectAbort(res, '分支切换请求连接已断开', (signal) =>
        service.switchBranch(req.params.id, leafMessageId, options, { signal })
      );
      if (!res.destroyed) {
        const snapshot = await service.getSessionState(req.params.id);
        res.json({
          session: snapshot.session,
          activeBranch: snapshot.activeBranch,
          ...(result.summaryMessage ? { summaryMessage: result.summaryMessage } : {}),
          ...(result.summarizedCount !== undefined ? { summarizedCount: result.summarizedCount } : {}),
        });
      }
    })
  );
  // 压缩为同步请求：等待摘要完成或失败后才返回
  router.post(
    '/api/sessions/:id/compact',
    asyncRoute(async (req, res) => {
      const result = await withDisconnectAbort(res, '压缩请求连接已断开', (signal) =>
        service.compact(req.params.id, selectionSchema.parse(req.body ?? {}), { signal })
      );
      if (!res.destroyed) {
        res.json(result);
      }
    })
  );
  router.post(
    '/api/sessions/:id/compact/cancel',
    asyncRoute(async (req, res) => {
      const { operationId } = z.object({ operationId: z.string().min(1).optional() }).parse(req.body ?? {});
      await service.cancelCompaction(req.params.id, operationId);
      res.json({ ok: true });
    })
  );
  // 运行中实时插话纠偏：不触发 409，消息入队等待下一轮注入
  router.post(
    '/api/sessions/:id/steer',
    asyncRoute(async (req, res) => {
      const result = await service.steerRun(req.params.id, steerSchema.parse(req.body ?? {}));
      res.status(202).json(result);
    })
  );
  router.get(
    '/api/sessions/:id/steer',
    asyncRoute(async (req, res) => {
      res.json(await service.getQueuedSteering(req.params.id));
    })
  );
  router.patch(
    '/api/sessions/:id/steer/:steeringId',
    asyncRoute(async (req, res) => {
      const { runId, input } = z.object({ runId: z.string().min(1), input: z.string() }).parse(req.body);
      res.json(await service.editQueuedSteering(req.params.id, runId, req.params.steeringId, input));
    })
  );
  router.delete(
    '/api/sessions/:id/steer/:steeringId',
    asyncRoute(async (req, res) => {
      const { runId } = z.object({ runId: z.string().min(1) }).parse(req.query);
      await service.removeQueuedSteering(req.params.id, runId, req.params.steeringId);
      res.json({ ok: true });
    })
  );
  router.post(
    '/api/sessions/:id/interrupt',
    asyncRoute(async (req, res) => {
      const { runId, ...request } = selectionSchema
        .extend({
          runId: z.string().min(1),
          input: z.string().trim().min(1),
          references: runSchema.shape.references,
          fallbackModel: selectionSchema.optional(),
        })
        .parse(req.body);
      const { completion, ...started } = await service.interruptRun(req.params.id, runId, request);
      void completion.catch((error) => {
        console.error('[AgentService] Interrupt replacement run failed:', error);
      });
      res.status(202).json(started);
    })
  );
  // 后台追加参考资料：持久入箱，不唤醒模型，实际提交以带来源的 message_committed 观察
  router.post(
    '/api/sessions/:id/references',
    asyncRoute(async (req, res) => {
      res.status(202).json(await service.appendReferences(req.params.id, appendReferencesSchema.parse(req.body)));
    })
  );
  // 收件箱可观测聚合：只有数量、等待时长与未投递原因，不返回资料正文
  router.get(
    '/api/sessions/:id/references',
    asyncRoute(async (req, res) => {
      res.json(await service.getReferenceInboxStats(req.params.id));
    })
  );
  // 立即返回 202 与运行标识，运行在后台执行，进度通过 SSE 推送
  router.post(
    '/api/sessions/:id/runs',
    asyncRoute(async (req, res) => {
      const { completion, ...started } = await service.startRun(req.params.id, runSchema.parse(req.body));
      // 运行循环之外的异常只记录日志，不影响已经返回的响应
      void completion.catch((error) => {
        console.error('[AgentService] Run failed outside the runtime loop:', error);
      });
      res.status(202).json(started);
    })
  );

  return router;
}
