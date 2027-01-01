/**
 * 处理运行状态查询、问题回答、审批与中止。
 * 实际运行由 /api/sessions/:id/runs 启动；这里只做查询与运行中控制。
 */
import { Router } from 'express';
import { z } from 'zod';
import type { AgentService } from '#agent/index.ts';
import { approvalDecisionField } from './schemas.ts';
import { asyncRoute } from './helpers.ts';

export function createRunsRouter<TState>(service: AgentService<TState>): Router {
  const router = Router();

  router.get(
    '/api/runs/:runId',
    asyncRoute(async (req, res) => {
      res.json(await service.getRun(req.params.runId));
    })
  );
  router.get(
    '/api/runs/:runId/state',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await service.getRunState(req.params.runId));
    })
  );
  router.post(
    '/api/runs/:runId/answer',
    asyncRoute(async (req, res) => {
      const { questionId } = z.object({ questionId: z.string().min(1) }).parse(req.body);
      await service.answerQuestion(req.params.runId, questionId, req.body.answer);
      res.json({ ok: true });
    })
  );
  router.post(
    '/api/runs/:runId/approve',
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          toolCallId: z.string().min(1),
          approved: z.boolean().optional(),
          decision: approvalDecisionField,
          feedback: z.string().max(2000).optional(),
        })
        .refine((data) => data.approved !== undefined || data.decision !== undefined, {
          message: 'approved or decision is required',
        })
        .parse(req.body);
      // 审批按 runId 与 toolCallId 成对校验，避免旧审批批准到下一次工具调用
      await service.approveTool(req.params.runId, body.toolCallId, {
        approved: body.approved,
        decision: body.decision,
        feedback: body.feedback,
      });
      res.json({ ok: true, runId: req.params.runId, ...body });
    })
  );
  router.post(
    '/api/runs/:runId/abort',
    asyncRoute(async (req, res) => {
      // 只请求中止，实际收尾由运行循环完成
      await service.abortRun(req.params.runId);
      res.json({ ok: true, runId: req.params.runId, aborted: true });
    })
  );

  return router;
}
