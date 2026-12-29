/**
 * 会话追踪路由：分页查询持久事件与读取 JSONL 原始轨迹。
 */
import { Router } from 'express';
import { z } from 'zod';
import type { AgentService } from '#agent/index.ts';
import { readSessionJsonlTraces } from '#agent/storage/trace-store.ts';
import { asyncRoute } from './helpers.ts';
import { cursorPageFields, eventTypesField, toEventTypes } from './schemas.ts';

export function createTracesRouter<TState>(service: AgentService<TState>, traceDir?: string): Router {
  const router = Router();

  router.get(
    '/api/sessions/:id/traces',
    asyncRoute(async (req, res) => {
      const query = z
        .strictObject({
          ...cursorPageFields,
          runId: z.string().min(1).optional(),
          types: eventTypesField,
        })
        .parse(req.query);
      res.json(await service.queryTraces(req.params.id, { ...query, types: toEventTypes(query.types) }));
    })
  );
  router.get(
    '/api/sessions/:id/traces/jsonl',
    asyncRoute(async (req, res) => {
      const query = z.strictObject({ limit: z.coerce.number().int().min(1).max(1000).optional() }).parse(req.query);
      await service.queryTraces(req.params.id, { limit: 1 });
      res.json({
        source: 'jsonl',
        sessionId: req.params.id,
        enabled: Boolean(traceDir),
        lines: traceDir ? readSessionJsonlTraces(traceDir, req.params.id, query.limit ?? 150) : [],
      });
    })
  );

  return router;
}
