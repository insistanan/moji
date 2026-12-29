import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AgentServiceError } from '../../a-base-agent/src/agent/index.ts';
import { ImageSourceError } from '../../a-base-agent/src/agent/runtime/context/model-images.ts';
import { imageTypes } from '../../shared/contracts.ts';

export function localOnly(port: number): RequestHandler {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return (req, res, next) => {
    const { host, origin } = req.headers;
    if (!host || !hosts.has(host) || (origin && origin !== `http://${host}`)) return res.sendStatus(403);
    const upload = req.method === 'POST' && req.path === '/api/images' && req.is([...imageTypes]);
    if (req.method !== 'GET' && !upload && !req.is('application/json')) return res.sendStatus(415);
    next();
  };
}

export const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof ZodError) return res.status(400).json({ error: error.issues[0].message });
  if (error instanceof ImageSourceError) return res.status(400).json({ error: error.message });
  if (error instanceof AgentServiceError) return res.status(error.status).json({ error: error.message });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: '请求的 JSON 格式不正确。' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: '上传内容过大，请减小文件或分次发送。' });
  console.error('无法完成操作', error.message);
  res.status(500).json({ error: '操作未完成，请检查本地服务。' });
};
