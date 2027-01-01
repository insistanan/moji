import { Router, type Request } from 'express';
import type { RemoteToolChannel } from '#agent/index.ts';
import { AgentServiceError } from '#agent/transport.ts';
import { writeSseHead } from './routes/sse.ts';

function bearer(req: Request): string {
  const value = req.headers.authorization;
  if (!value?.startsWith('Bearer ')) {
    throw new AgentServiceError('TOOL_HOST_UNAUTHORIZED', '工具通道需要 Bearer token', 401);
  }
  return value.slice(7);
}

/** 通用宿主工具传输；所有业务校验、领取和结算由底座协调器完成。 */
export function createToolHostRouter(broker: RemoteToolChannel): Router {
  const router = Router();
  router.post('/api/tool-hosts', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(broker.register(req.body));
  });
  router.put('/api/tool-hosts/:hostId/tools', (req, res) => {
    res.json(broker.updateTools(req.params.hostId, bearer(req), req.body));
  });
  router.delete('/api/tool-hosts/:hostId', (req, res) => {
    broker.unregister(req.params.hostId, bearer(req));
    res.json({ ok: true });
  });
  router.get('/api/tool-hosts/:hostId/events', (req, res) => {
    // 订阅校验在发送 SSE 响应头之前完成，409/401 仍能按 JSON 错误返回。
    const token = bearer(req);
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let drainTimeout: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    const release = () => {
      released = true;
      unsubscribe?.();
      if (heartbeat) {
        clearInterval(heartbeat);
      }
      if (drainTimeout) {
        clearTimeout(drainTimeout);
      }
    };
    res.once('close', release);
    res.once('error', release);
    res.on('drain', () => {
      if (drainTimeout) {
        clearTimeout(drainTimeout);
      }
      drainTimeout = undefined;
    });
    try {
      unsubscribe = broker.subscribe(
        req.params.hostId,
        token,
        (frame) => {
          if (res.destroyed || released) {
            throw new Error('工具宿主连接已断开');
          }
          if (res.writableNeedDrain) {
            res.destroy();
            release();
            throw new Error('工具宿主读取过慢，执行通道已断开');
          }
          writeSseHead(res);
          // 执行请求不是持久 SSE 事件；重连使用活动调用快照，不能按游标重放副作用。
          if (!res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)) {
            // write(false) 表示数据已进入缓冲；允许这一帧排空，禁止继续无限堆积。
            drainTimeout = setTimeout(() => {
              res.destroy();
              release();
            }, 30_000);
            drainTimeout.unref();
          }
        },
        () => {
          release();
          res.end();
        }
      );
      if (released) {
        unsubscribe();
        return;
      }
      heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableNeedDrain && !res.write(': heartbeat\n\n')) {
          res.destroy();
          release();
        }
      }, 15_000);
      heartbeat.unref();
    } catch (error) {
      release();
      throw error;
    }
  });
  router.post('/api/tool-hosts/:hostId/calls/:callId/claim', (req, res) => {
    res.json(broker.claim(req.params.hostId, bearer(req), req.params.callId, req.body));
  });
  router.post('/api/tool-hosts/:hostId/calls/:callId/result', (req, res) => {
    broker.submit(req.params.hostId, bearer(req), req.params.callId, req.body);
    res.json({ ok: true });
  });
  router.post('/api/tool-hosts/:hostId/calls/:callId/progress', (req, res) => {
    broker.progress(req.params.hostId, bearer(req), req.params.callId, req.body);
    res.json({ ok: true });
  });
  return router;
}
