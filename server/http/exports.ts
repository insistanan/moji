import { existsSync, readFileSync } from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import { AgentServiceError } from '@agent/errors.ts';
import {
  compiledRequest,
  confirmRequest,
  patchRequest,
  prepareRequest,
  reproposeRequest,
  restoreRequest,
  reviseRequest,
} from '@shared/export/protocol.ts';
import type { ExportService } from '../chat/export/service.ts';

const id = z.string().regex(/^[\w-]{1,128}$/);
const versionNumber = z.coerce.number().int().positive();

export function exportRoutes(exports: ExportService) {
  const router = Router();
  router.get('/exports/events/:session', (req, res) => {
    const session = id.parse(req.params.session);
    exports.subscribe(session, res);
  });
  router.post('/exports/prepare', async (req, res) => {
    const input = prepareRequest.parse(req.body);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    res.json(await exports.prepare(input, controller.signal));
  });
  router.get('/exports/session/:session', (req, res) => {
    res.json(exports.listForSession(id.parse(req.params.session)));
  });
  router.get('/exports/:id', async (req, res) => {
    const record = await exports.getRecord(id.parse(req.params.id));
    const key = String(record.currentVersion);
    const current = record.currentVersion;
    const parent = record.versions.find((entry) => entry.version === current)?.basedOn;
    const specs: typeof record.specs = current ? { [key]: record.specs[key] } : {};
    if (parent) specs[String(parent)] = record.specs[String(parent)];
    res.json({
      record: {
        ...record,
        specs,
        assets: current ? { [key]: record.assets[key] } : {},
        sourceSnapshot: undefined,
        originalScope: undefined,
        approvedVersions: undefined,
        requestKeys: undefined,
        pendingBrief: undefined,
      },
    });
  });
  router.get('/exports/:id/sources', async (req, res) => {
    res.json(await exports.sourcePreview(id.parse(req.params.id)));
  });
  // 生成任务独立于本次 HTTP 连接：响应丢失或关闭面板不取消任务，只能用显式 cancel 停止。
  router.post('/exports/:id/confirm', async (req, res) => {
    const input = confirmRequest.parse(req.body);
    res.json(await exports.confirm(id.parse(req.params.id), input));
  });
  router.post('/exports/:id/revise', async (req, res) => {
    const input = reviseRequest.parse(req.body);
    res.json(await exports.revise(id.parse(req.params.id), input));
  });
  router.post('/exports/:id/patch', async (req, res) => {
    res.json(await exports.patch(id.parse(req.params.id), patchRequest.parse(req.body)));
  });
  router.post('/exports/:id/repropose', async (req, res) => {
    const input = reproposeRequest.parse(req.body);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    res.json(await exports.repropose(id.parse(req.params.id), input, controller.signal));
  });
  router.post('/exports/:id/cancel', (req, res) => {
    res.json(exports.cancel(id.parse(req.params.id)));
  });
  router.post('/exports/:id/restore', async (req, res) => {
    res.json(await exports.restore(id.parse(req.params.id), restoreRequest.parse(req.body)));
  });
  router.post('/exports/:id/compiled', (req, res) => {
    res.json(exports.compiled(id.parse(req.params.id), compiledRequest.parse(req.body)));
  });
  router.post('/exports/:id/client-error', (req, res) => {
    const input = z
      .strictObject({ version: z.number().int().positive(), message: z.string().trim().max(300) })
      .parse(req.body);
    res.json(exports.clientError(id.parse(req.params.id), input));
  });
  router.post('/exports/:id/remove', (req, res) => {
    res.json(exports.remove(id.parse(req.params.id)));
  });
  router.delete('/exports/:id', (req, res) => {
    res.json(exports.remove(id.parse(req.params.id)));
  });
  // 资源单独按需取，不随状态一起传大文本或图片。
  router.get('/exports/:id/assets/:version/:asset', async (req, res) => {
    const version = versionNumber.parse(req.params.version);
    const assetId = id.parse(req.params.asset);
    const { path, manifest } = await exports.assetFile(id.parse(req.params.id), version, assetId);
    if (!existsSync(path)) throw new AgentServiceError('ASSET_MISSING', '资源文件已不可用，请重新生成。', 404);
    res
      .set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', ETag: `"${manifest.hash}"` })
      .type(manifest.mime)
      .send(readFileSync(path));
  });
  return router;
}
