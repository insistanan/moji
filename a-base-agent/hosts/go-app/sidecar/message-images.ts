import type { Express } from 'express';
import { isUserInputMessage, type BlobStore, type InternalMessage, type SessionRepository } from '#agent/index.ts';
import { asyncRoute } from '#server/routes/helpers.ts';

function messageImages(message: InternalMessage) {
  const images = [];
  for (const block of message.content) {
    if (block.type === 'image') {
      images.push(block);
    } else if (block.type === 'tool_result' && block.isError === false) {
      for (const part of block.content) {
        if (part.type === 'image') {
          images.push(part);
        }
      }
    }
  }
  return images;
}

export function uploadAliases(branch: InternalMessage[], starting?: { runId: string; count: number }) {
  const input = branch.filter(isUserInputMessage).at(-1);
  // 有待投递资料时，首轮预算可能在新输入落库前就构造动态上下文。
  const count = starting && input?.runId !== starting.runId ? starting.count : input ? messageImages(input).length : 0;
  return Array.from({ length: count }, (_, i) => `upload-${i + 1}`);
}

export function registerMessageImages(
  app: Express,
  repo: Pick<SessionRepository, 'getActiveBranchMessages' | 'getSession'>,
  store: Pick<BlobStore, 'readBuffer'>
) {
  app.get(
    '/api/sessions/:id/messages/:mid/images/:index',
    asyncRoute(async (req, res) => {
      res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      const { id, mid, index } = req.params;
      const session = await repo.getSession(id);
      if (!session || !/^[1-9]\d{0,5}$/.test(index)) {
        res.status(404).json({ error: '图片不可用。' });
        return;
      }
      const branch = await repo.getActiveBranchMessages(id);
      const message = branch.find((item) => item.sessionId === id && item.id === mid);
      const image = message && messageImages(message)[Number(index) - 1];
      if (!image || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType)) {
        res.status(404).json({ error: '当前分支没有这张图片。' });
        return;
      }
      const file = image.blobId
        ? store.readBuffer(image.blobId)
        : image.data && {
            buffer: Buffer.from(image.data, 'base64'),
            mimeType: image.mimeType,
          };
      if (!file || file.mimeType !== image.mimeType || file.buffer.length > 10 * 1024 ** 2) {
        res.status(404).json({ error: '图片不可用或过大。' });
        return;
      }
      res.set('Content-Type', file.mimeType).end(file.buffer);
    })
  );
}
