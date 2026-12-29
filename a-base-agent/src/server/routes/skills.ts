import { Router } from 'express';
import { z } from 'zod';
import type { AgentKernel } from '#agent/index.ts';
import { asyncRoute } from './helpers.ts';
import { selectionSchema } from './schemas.ts';

/** 技能分析可携带的模型字段子集；限额与裁剪规则沿用运行请求校验。 */
const skillAnalysisModelSchema = selectionSchema.pick({
  modelKey: true,
  protocol: true,
  model: true,
  apiKey: true,
  baseUrl: true,
  contextWindow: true,
  maxOutputTokens: true,
});

const skillAnalysisQuery = z.object({ model: skillAnalysisModelSchema.default({}) });
const skillAnalysisBodySchema = z.union([
  skillAnalysisQuery.extend({ id: z.string().trim().min(1), approve: z.boolean() }),
  skillAnalysisQuery.extend({ id: z.never().optional(), approve: z.never().optional() }),
]);

export function createSkillRouter(skills: AgentKernel['skills']) {
  const router = Router();
  router.get('/api/skills', (req, res) => {
    const { q, offset, limit } = z
      .object({
        q: z.string().optional(),
        offset: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().positive().max(500).optional(),
      })
      .parse(req.query);
    res.json(skills.list(q, offset, limit));
  });
  router.post(
    '/api/skills/analysis',
    asyncRoute(async (req, res) => {
      const { id, approve, model } = skillAnalysisBodySchema.parse(req.body ?? {});
      if (id !== undefined) {
        await skills.decide(model, id, approve);
      }
      res.json(skills.proposal(model));
    })
  );
  router.get('/api/skills/:name', (req, res) => {
    res.json(skills.get(req.params.name));
  });
  router.post(
    '/api/skills/import',
    asyncRoute(async (req, res) => {
      const files = z.record(z.string(), z.string()).parse(req.body.files);
      const results = await skills.uploadWithResults(files);
      res.json({
        imported: results.map((result) => result.definition.name),
        results: results.map((result) => ({
          name: result.definition.name,
          outcome: result.outcome,
          applied: result.applied,
          changed: result.changed,
          category: result.candidate.definition.category,
          tags: result.candidate.definition.tags,
          analysis: result.candidate.analysis,
          enabled: result.library.enabled,
          conflicts: result.library.conflicts?.length ?? 0,
        })),
      });
    })
  );
  router.post(
    '/api/skills/sync',
    asyncRoute(async (_req, res) => {
      await skills.sync();
      res.json(skills.list());
    })
  );
  router.patch(
    '/api/skills',
    asyncRoute(async (req, res) => {
      const { names, ...changes } = z
        .object({
          names: z.array(z.string()).min(1),
          enabled: z.boolean().optional(),
          retry: z.boolean().optional(),
          use: z.string().optional(),
          manual: z
            .object({
              tags: z.array(z.string().max(64)).max(20).optional(),
              category: z.string().max(60).optional(),
              description: z.string().max(500).optional(),
            })
            .optional(),
        })
        .parse(req.body);
      await skills.update(names, changes);
      res.json({ updated: names });
    })
  );
  return router;
}
