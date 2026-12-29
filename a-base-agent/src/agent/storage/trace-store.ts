/**
 * JSONL 运行追踪存储：路径映射（安全防穿越）、异步批量追加与有界尾部读取。
 * 监听器只负责订阅并交给本模块的异步批写能力；HTTP 追踪查询复用同一读取能力。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 小写白名单 ID 保留原名，其余采用哈希，避免路径穿越、Windows 保留名及大小写碰撞。 */
export function safeTracePath(traceDir: string, sessionId: string): string {
  const safeId =
    /^[a-z0-9_-]+$/.test(sessionId) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(sessionId)
      ? sessionId
      : `escaped.${createHash('sha256').update(sessionId).digest('hex')}`;
  return join(traceDir, `${safeId}.jsonl`);
}

/** 单个会话文件的异步批写器：同一微任务内的事件合并为一次追加写入，失败仅记录不中断后续写入。 */
export class TraceFileWriter {
  private pendingLines: string[] = [];
  private scheduled = false;
  private writeChain: Promise<void> = Promise.resolve();
  private firstWriteError: unknown;

  constructor(private readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  append(line: string): void {
    this.pendingLines.push(line);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        void this.drain();
      });
    }
  }

  private drain(): Promise<void> {
    this.scheduled = false;
    if (this.pendingLines.length === 0) {
      return this.writeChain;
    }
    const chunk = this.pendingLines.join('\n') + '\n';
    this.pendingLines = [];
    this.writeChain = this.writeChain
      .then(() => appendFile(this.filePath, chunk, 'utf8'))
      .catch((err) => {
        this.firstWriteError ??= err;
        console.error('[TraceFileWriter] Failed to append trace chunk:', err);
      });
    return this.writeChain;
  }

  async flush(): Promise<void> {
    await this.drain();
    if (this.firstWriteError) {
      throw this.firstWriteError;
    }
  }
}

/** 有界读取文件尾部（最多 512 KiB），避免随历史日志增长读取整个文件。 */
export function readSessionJsonlTraces(traceDir: string, sessionId: string, limit = 150): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('Invalid trace line limit');
  }
  const filePath = safeTracePath(traceDir, sessionId);
  if (!existsSync(filePath)) {
    return [];
  }
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - 512 * 1024);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!count) {
        break;
      }
      read += count;
    }
    const raw = buffer.subarray(0, read).toString('utf8');
    const complete = start > 0 ? raw.slice(raw.indexOf('\n') + 1) : raw;
    if (start > 0 && !raw.includes('\n')) {
      return [];
    }
    return complete.split('\n').filter(Boolean).slice(-limit);
  } finally {
    closeSync(fd);
  }
}
