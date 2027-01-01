import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AgentServiceError, ImageSourceError } from '@agent/errors.ts';
import { imageTypes } from '@shared/media/images.ts';

function proxyConfig() {
  const external = process.env.MOJI_ORIGIN;
  const secret = process.env.MOJI_PROXY_SECRET;
  if (external || secret) {
    if (process.argv.includes('--dev')) throw new Error('开发模式不提供远程访问。');
    if (!external || !external.startsWith('https://') || new URL(external).origin !== external)
      throw new Error('MOJI_ORIGIN 必须是完整的 HTTPS 来源，不含路径或末尾斜杠。');
    if (!secret || !/^[A-Za-z0-9_-]{32,128}$/.test(secret))
      throw new Error('远程访问需要 32 至 128 位的 MOJI_PROXY_SECRET。');
  }
  const authority = external && new URL(external).host;
  return { external, secret, authority };
}
export function requestBoundary(port: number): RequestHandler {
  const { external, secret, authority } = proxyConfig();
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return (req, res, next) => {
    const { host, origin } = req.headers;
    if (external) {
      if (
        host !== authority ||
        req.headers['x-moji-proxy'] !== secret ||
        (origin !== undefined && origin !== external) ||
        (req.method === 'POST' && origin !== external)
      )
        return res.sendStatus(403);
    } else if (!host || !hosts.has(host) || (origin !== undefined && origin !== `http://${host}`)) {
      return res.sendStatus(403);
    }
    res.set('Content-Security-Policy', "frame-ancestors 'self'");
    const upload = req.method === 'POST' && req.path === '/api/images' && req.is([...imageTypes]);
    const document =
      req.method === 'POST' &&
      ['/api/originals', '/api/documents/chunk'].includes(req.path) &&
      req.is('application/octet-stream');
    if (req.method !== 'GET' && !upload && !document && !req.is('application/json')) return res.sendStatus(415);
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
