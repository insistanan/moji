/**
 * 媒体与子代理路由：按内容寻址读取外部化媒体文件，列出公开子代理定义。
 */
import { Router } from 'express';
import type { AgentService, PublicSubagentDefinition } from '#agent/index.ts';
import { isValidBlobId } from '#agent/storage/media-codec.ts';

export function createMediaRouter<TState>(service: AgentService<TState>): Router {
  const router = Router();

  // 按内容寻址 ID 读取外部化的媒体文件；isValidBlobId 拦截非法路径
  router.get('/api/blobs/:blobId', (req, res) => {
    const blobId = req.params.blobId;
    if (!isValidBlobId(blobId)) {
      res.status(400).json({ code: 'INVALID_BLOB_ID', error: 'Invalid blob id' });
      return;
    }
    const found = service.getBlobStore()?.readBuffer(blobId);
    if (!found) {
      res.status(404).json({ code: 'BLOB_NOT_FOUND', error: 'Blob not found' });
      return;
    }
    res.setHeader('Content-Type', found.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(found.buffer);
  });

  return router;
}

export function createSubagentsRouter(listSubagents: () => PublicSubagentDefinition[]): Router {
  const router = Router();
  router.get('/api/subagents', (_req, res) => {
    res.json({ subagents: listSubagents() });
  });
  return router;
}
