import express from 'express';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { z } from 'zod';
import { startAgent } from './agent.ts';
import { createMessageState } from './chat/messageState.ts';
import { createApi } from './http/api.ts';
import { requestBoundary } from './http/middleware.ts';

const portNumber = z.coerce.number().int().min(1).max(65535);
const container = process.env.MOJI_CONTAINER === '1';
const port = portNumber.parse(process.env.PORT ?? 9882);
const publicPort = container ? portNumber.parse(process.env.MOJI_PUBLIC_PORT ?? port) : undefined;
const dev = process.argv.includes('--dev');

// 直接绑定最终的 HTTP 服务，避免探测空闲端口后再启动产生竞争。
async function listen(server: Server) {
  const host = container ? '0.0.0.0' : '127.0.0.1';
  const automatic = !container && process.env.PORT === undefined;
  let candidate = port;
  for (;;) {
    try {
      server.listen(candidate, host);
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('无法获取监听端口。');
      return address.port;
    } catch (error) {
      if (!automatic || candidate === 0 || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      // 优先用相邻端口，连续被占用时交给系统分配。
      candidate = candidate < port + 15 ? candidate + 1 : 0;
    }
  }
}

const messages = createMessageState();
const kernel = await startAgent(messages);
const app = express();
const server = createServer(app);
const api = await createApi(kernel, messages);
const vite = dev
  ? await (await import('vite')).createServer({
      root: resolve('web'),
      server: {
        middlewareMode: true,
        hmr: { server },
        fs: {
          allow: ['web', 'shared', 'node_modules'].map((dir) => resolve(dir)),
          deny: ['**/data/**', '**/.env*', '**/.git/**'],
        },
      },
    })
  : undefined;

const boundPort = await listen(server);
app.disable('x-powered-by');
app.use(requestBoundary(publicPort ?? boundPort));
app.use('/api', api.router);
// 生产入口位于 server/dist；便携版的工作目录用来存放 data，而非静态资源。
app.use(vite ? vite.middlewares : express.static(resolve(import.meta.dirname, '../../web/dist')));
export const url = process.env.MOJI_ORIGIN || `http://127.0.0.1:${publicPort ?? boundPort}`;
console.log(`墨叽   ${url}`);
if (boundPort !== port) console.log(`端口 ${port} 已占用，已改用 ${boundPort}。`);

async function stop() {
  server.close();
  server.closeAllConnections();
  await vite?.close();
  api.close();
  await kernel.close({ preservePendingApprovals: true });
  messages.close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
