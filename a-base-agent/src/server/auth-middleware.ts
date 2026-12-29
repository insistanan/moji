/**
 * 可选 API 鉴权中间件：配置 AGENT_API_TOKEN 后保护所有 /api/* 管理与运行接口。
 *
 * 豁免规则：
 * - GET /api/health 保持公开，供健康检查探针使用；
 * - /api/tool-hosts/:hostId/* 由各自宿主独立的 Bearer token 鉴权（见 tool-host-routes.ts），
 *   但注册入口 POST /api/tool-hosts 仍受 API token 保护，防止未授权注册远程工具。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

const TOOL_HOST_SCOPED_PATH = /^\/api\/tool-hosts\/[^/]+(?:\/|$)/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function tokensEqual(expectedDigest: Buffer, candidate: string): boolean {
  return timingSafeEqual(expectedDigest, sha256(candidate));
}

/** 创建基于 Bearer token 的 API 鉴权中间件；token 未配置或为空白时返回直通中间件。 */
export function createApiTokenAuthMiddleware(expectedToken?: string): RequestHandler {
  const normalized = expectedToken?.trim();
  if (!normalized) {
    return (_req, _res, next) => next();
  }
  const expectedDigest = sha256(normalized);
  return (req, res, next) => {
    if (!req.path.startsWith('/api/')) {
      return next();
    }
    if (req.method === 'GET' && req.path === '/api/health') {
      return next();
    }
    if (TOOL_HOST_SCOPED_PATH.test(req.path)) {
      return next();
    }

    const authHeader = req.headers.authorization;
    const candidate = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!candidate || !tokensEqual(expectedDigest, candidate)) {
      res.status(401).json({ code: 'UNAUTHORIZED', error: '需要有效的 Bearer API token' });
      return;
    }
    next();
  };
}
