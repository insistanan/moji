/**
 * 会话事件流的帧编码、断线补发与背压处理。
 */
import type { Request, Response } from 'express';

const SLOW_CLIENT_TIMEOUT_MS = 30_000;
export const MAX_PENDING_LIVE_BYTES = 256 * 1024;

/** 持久帧携带 id，供客户端通过 Last-Event-ID 续传。 */
export function sseFrame(name: string, data: unknown, cursor?: number | null): string {
  return `${cursor == null ? '' : `id: ${cursor}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** 未发送过响应头时写入 SSE 响应头并 flushHeaders；所有 SSE 端点共用这一份头定义。 */
export function writeSseHead(res: Response): void {
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
  }
}

/** 读取 Last-Event-ID 头并解析为数字游标；缺失或非法时返回 undefined。 */
export function readLastEventId(req: Request): number | undefined {
  const raw = req.get('Last-Event-ID');
  if (!raw) {
    return undefined;
  }
  const cursor = Number(raw);
  return Number.isFinite(cursor) ? cursor : undefined;
}

/** 先送补发和快照，再送实时帧。write(false) 的那一帧已被接收，drain 后从下一帧继续。 */
export interface SseOptions {
  slowClientTimeoutMs?: number;
  maxPendingBytes?: number;
}

export function createSseWriter(
  res: Response,
  initial: Iterator<string>,
  { slowClientTimeoutMs = SLOW_CLIENT_TIMEOUT_MS, maxPendingBytes = MAX_PENDING_LIVE_BYTES }: SseOptions = {}
) {
  writeSseHead(res);
  const pending: string[] = [];
  let pendingBytes = 0;
  type ReadSnapshot = () => string | Promise<string>;
  let pendingSnapshot: ReadSnapshot | undefined;
  let revision = 0;
  let writes = 0;
  function refresh(read: ReadSnapshot) {
    const current = revision;
    const before = writes;
    const frame = read();
    if (typeof frame === 'string') {
      return send(frame);
    }
    void frame
      .then((value) => {
        if (current !== revision || res.destroyed || res.writableEnded) {
          return;
        }
        if (drainTimeout) {
          pendingSnapshot = read;
        } else if (before !== writes) {
          refresh(read);
        } else {
          send(value);
        }
      })
      .catch((error) => {
        if (current !== revision || res.destroyed) {
          return;
        }
        console.error('[SSE] 读取快照失败:', error);
        res.destroy();
      });
  }
  let replay: Iterator<string> | undefined = initial;
  let drainTimeout: ReturnType<typeof setTimeout> | undefined;
  function send(frame: string) {
    if (res.write(frame)) {
      return;
    }
    drainTimeout = setTimeout(() => res.destroy(), slowClientTimeoutMs);
    drainTimeout.unref();
  }
  function drain() {
    clearTimeout(drainTimeout);
    drainTimeout = undefined;
    while (!drainTimeout && !res.destroyed && !res.writableEnded) {
      if (replay) {
        const next = replay.next();
        if (!next.done) {
          send(next.value);
          continue;
        }
        replay = undefined;
      }
      const frame = pending.shift();
      if (frame === undefined) {
        const snapshot = pendingSnapshot;
        pendingSnapshot = undefined;
        if (snapshot) {
          refresh(snapshot);
        }
        break;
      }
      pendingBytes -= Buffer.byteLength(frame);
      send(frame);
    }
  }
  const onDrain = () => {
    try {
      drain();
    } catch (error) {
      console.error('[SSE] 续传失败，关闭连接:', error);
      res.destroy();
    }
  };
  res.on('drain', onDrain);
  const heartbeat = setInterval(() => {
    if (!drainTimeout && !res.destroyed && !res.writableEnded) {
      send(': ping\n\n');
    }
  }, 20_000);
  heartbeat.unref();
  res.once('close', () => {
    clearInterval(heartbeat);
    clearTimeout(drainTimeout);
    res.off('drain', onDrain);
    pending.length = 0;
    replay = undefined;
    pendingSnapshot = undefined;
  });
  drain();
  return {
    write(frame: string) {
      if (res.destroyed || res.writableEnded) {
        return;
      }
      writes++;
      if (!drainTimeout) {
        return send(frame);
      }
      pendingBytes += Buffer.byteLength(frame);
      if (pendingBytes > maxPendingBytes) {
        res.destroy();
        return;
      }
      pending.push(frame);
    },
    snapshot(read?: ReadSnapshot) {
      revision++;
      pendingSnapshot = undefined;
      if (!read || res.destroyed || res.writableEnded) {
        return;
      }
      // 暂停期间只记一次刷新请求。先送完实时事实，再读取相同时间点的权威快照和游标。
      if (drainTimeout) {
        pendingSnapshot = read;
      } else {
        refresh(read);
      }
    },
  };
}
