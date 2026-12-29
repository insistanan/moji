import express from 'express';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { z } from 'zod';
import { startAgent } from './agent.ts';
import { createMessageState } from './chat/messageState.ts';
import { createApi } from './http/api.ts';
import { localOnly } from './http/middleware.ts';

const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(process.env.PORT ?? 3210);
const messages = createMessageState();
const kernel = await startAgent(messages);
const app = express();
const server = createServer(app);
app.disable('x-powered-by');
app.use(localOnly(port));
app.use('/api', await createApi(kernel, messages));

const dev = process.argv.includes('--dev');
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
app.use(vite ? vite.middlewares : express.static('web/dist'));
server.listen(port, '127.0.0.1', () => console.log(`墨叽   http://127.0.0.1:${port}`));
async function stop() {
  server.close();
  server.closeAllConnections();
  await vite?.close();
  await kernel.close({ preservePendingApprovals: true });
  messages.close();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
