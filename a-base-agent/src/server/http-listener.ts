import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Express } from 'express';

const JSON_LIMIT_PATTERN = /^\d+(?:\.\d+)?\s*(?:b|kb|mb|gb)?$/i;

/** 读取并校验起始端口；未配置时从 3000 开始。 */
export function readServerPort(portValue = process.env.PORT ?? '3000'): number {
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue.trim()) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT 必须是 1 到 65535 之间的整数');
  }
  return port;
}

/** 读取并校验监听地址；默认绑定 127.0.0.1，避免将未鉴权的管理接口直接暴露到局域网。 */
export function readServerHost(hostValue = process.env.HOST ?? '127.0.0.1'): string {
  const host = hostValue.trim();
  if (!host || /\s/.test(host)) {
    throw new Error('HOST 必须是非空的主机名或 IP 地址');
  }
  return host;
}

/** 判断监听地址是否仅限本机回环。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/**
 * 读取 JSON 请求体上限：未配置或显式设置为 infinity / unlimited 时返回 Infinity（保持默认无固定图片额度）；
 * 配置正字节数或带单位字符串（如 20mb、512kb）时原样交由 express.json 解析，非法值明确失败。
 */
export function readJsonBodyLimit(limitValue = process.env.AGENT_JSON_BODY_LIMIT): number | string {
  if (limitValue === undefined) {
    return Infinity;
  }
  const trimmed = limitValue.trim();
  if (!trimmed) {
    throw new Error('AGENT_JSON_BODY_LIMIT 不能为空');
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'infinity' || lower === 'unlimited') {
    return Infinity;
  }
  if (/^\d+$/.test(trimmed)) {
    const bytes = Number(trimmed);
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      throw new Error('AGENT_JSON_BODY_LIMIT 必须是正整数、带单位大小（如 20mb）或 unlimited');
    }
    return bytes;
  }
  if (!JSON_LIMIT_PATTERN.test(trimmed)) {
    throw new Error('AGENT_JSON_BODY_LIMIT 必须是正整数、带单位大小（如 20mb）或 unlimited');
  }
  const numericPrefix = Number.parseFloat(trimmed);
  if (!Number.isFinite(numericPrefix) || numericPrefix <= 0) {
    throw new Error('AGENT_JSON_BODY_LIMIT 必须大于 0');
  }
  return trimmed;
}

/** 直接尝试监听，端口占用时递增重试，避免预先探测与正式绑定之间的竞争。 */
export async function listenOnAvailablePort(
  app: Express,
  initialPort: number,
  host = '0.0.0.0'
): Promise<{ server: Server; host: string; port: number }> {
  const server = createServer(app);
  let port = initialPort;
  while (true) {
    try {
      server.listen(port, host);
      await once(server, 'listening');
      return { server, host, port };
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE') {
        throw error;
      }
      if (port === 65_535) {
        throw new Error(`从 ${initialPort} 到 65535 没有可用的监听端口`, { cause: error });
      }
      console.warn(`端口 ${port} 已被占用，尝试端口 ${port + 1}`);
      port++;
    }
  }
}
