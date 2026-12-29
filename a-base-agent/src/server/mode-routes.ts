import { asyncRoute } from './routes/helpers.ts';
import { Router } from 'express';
import type { ModeManager } from '#agent/index.ts';

/** 配置接口只操作自定义定义；权限切换仍走审批和分支治理。 */
export function createModeRouter(manager: ModeManager): Router {
  const router = Router();
  router.get('/api/modes', (_req, res) => {
    res.json({ modes: manager.list() });
  });
  router.get('/api/modes/:id', (req, res) => {
    res.json(manager.get(req.params.id));
  });
  router.post('/api/modes', (req, res) => {
    res.status(201).json(manager.create(req.body));
  });
  router.patch('/api/modes/:id', (req, res) => {
    res.json(manager.update(req.params.id, req.body));
  });
  router.delete(
    '/api/modes/:id',
    asyncRoute(async (req, res) => {
      await manager.delete(req.params.id);
      res.json({ ok: true });
    })
  );
  return router;
}
