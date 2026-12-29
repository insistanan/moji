/**
 * MCP 传输层实现：
 * 1. createMcpStdioTransport：基于子进程 stdin/stdout 的换行分隔 JSON-RPC 2.0；
 * 2. createMcpHttpTransport：基于 Streamable HTTP（POST JSON/SSE + 可选 GET SSE + DELETE 会话清理），
 *    HTTP 执行器由宿主通过 httpClient 显式注入，保持核心与扩展零出站网络硬耦合。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { JsonRpcMessage, JsonRpcNotification, JsonRpcRequest, McpHttpClient, McpTransport } from './types.ts';

export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';

export interface McpStdioTransportOptions {
  command: string;
  args?: string[];
  cwd?: string;
  /** 显式传入子进程环境变量；不隐式读取宿主全局环境。 */
  env?: Record<string, string>;
  /** 可选 stderr 观察回调。 */
  onStderr?: (text: string) => void;
  /** 关闭时等待子进程退出的宽限时间（毫秒），默认 2000。 */
  shutdownGraceMs?: number;
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return typeof value === 'object' && value !== null && (value as { jsonrpc?: unknown }).jsonrpc === '2.0';
}

/** 创建基于 stdio 的 MCP 传输。 */
export function createMcpStdioTransport(options: McpStdioTransportOptions): McpTransport {
  let child: ChildProcessWithoutNullStreams | null = null;
  let buffer = '';
  let closed = false;

  const transport: McpTransport = {
    async start() {
      if (child) {
        return;
      }
      closed = false;
      buffer = '';
      const proc = spawn(options.command, options.args ?? [], {
        cwd: options.cwd,
        env: options.env ?? {},
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = proc;

      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          proc.off('error', onEarlyError);
          resolve();
        };
        const onEarlyError = (err: Error) => {
          proc.off('spawn', onSpawn);
          child = null;
          reject(err);
        };
        proc.once('spawn', onSpawn);
        proc.once('error', onEarlyError);
      });

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        while (true) {
          const newlineIdx = buffer.indexOf('\n');
          if (newlineIdx === -1) {
            break;
          }
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, '').trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) {
            continue;
          }
          try {
            const parsed: unknown = JSON.parse(line);
            if (isJsonRpcMessage(parsed)) {
              transport.onMessage?.(parsed);
            } else {
              transport.onError?.(new Error(`MCP stdio 收到非 JSON-RPC 2.0 消息: ${line.slice(0, 120)}`));
            }
          } catch (err) {
            transport.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        options.onStderr?.(chunk);
      });

      proc.stdin.on('error', (err) => transport.onError?.(err));
      proc.on('error', (err) => {
        transport.onError?.(err);
      });

      proc.on('close', () => {
        child = null;
        if (!closed) {
          closed = true;
          transport.onClose?.();
        }
      });
    },

    async send(message: JsonRpcRequest | JsonRpcNotification) {
      if (!child || closed || child.stdin.destroyed) {
        throw new Error('MCP stdio transport is not connected');
      }
      const line = `${JSON.stringify(message)}\n`;
      const { stdin } = child;
      await new Promise<void>((resolve, reject) => {
        stdin.write(line, 'utf8', (err) => (err ? reject(err) : resolve()));
      });
    },

    async close() {
      const proc = child;
      child = null;
      if (closed) {
        return;
      }
      closed = true;
      if (!proc) {
        transport.onClose?.();
        return;
      }

      await new Promise<void>((resolve) => {
        let force: ReturnType<typeof setTimeout> | undefined;
        const stop = setTimeout(() => {
          proc.kill('SIGTERM');
          force = setTimeout(() => proc.kill('SIGKILL'), 300);
        }, options.shutdownGraceMs ?? 2000);
        proc.once('close', () => {
          clearTimeout(stop);
          clearTimeout(force);
          resolve();
        });
        proc.stdin.end();
      });

      transport.onClose?.();
    },
  };

  return transport;
}

export interface McpHttpTransportOptions {
  /** MCP Streamable HTTP 端点 URL。 */
  url: string;
  /** 宿主注入的 HTTP 执行器（例如 `(url, init) => fetch(url, init)`）。 */
  httpClient: McpHttpClient;
  /** 附加静态请求头（如 Authorization）。 */
  headers?: Record<string, string>;
  /** MCP 协议版本头，默认 '2025-03-26'。 */
  protocolVersion?: string;
  /**
   * 是否在握手拿到 sessionId 后通过 GET 打开服务端事件流以接收 list_changed 等异步通知。
   * 默认 false；当服务端支持 Streamable HTTP GET SSE 时可显式开启。
   */
  openEventStream?: boolean;
}

/** 增量解析 SSE 流中的 data 负载并回调。 */
async function consumeSseStream(stream: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (payload) {
      onData(payload);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const idx = buffer.indexOf('\n');
        if (idx === -1) {
          break;
        }
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          flushEvent();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    const rest = decoder.decode();
    if (rest) {
      buffer += rest;
    }
    if (buffer.startsWith('data:')) {
      dataLines.push(buffer.slice(5).replace(/\r$/, '').trimStart());
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }
}

/** 创建基于 Streamable HTTP 的 MCP 传输。 */
export function createMcpHttpTransport(options: McpHttpTransportOptions): McpTransport {
  const doHttp = options.httpClient;
  const protocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
  let started = false;
  let closed = false;
  let sessionId: string | undefined;
  let lifetime = new AbortController();
  let sseController: AbortController | null = null;
  let sseTask: Promise<void> | null = null;

  const dispatchPayload = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    const parsed: unknown = JSON.parse(trimmed);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (isJsonRpcMessage(item)) {
        transport.onMessage?.(item);
      } else {
        transport.onError?.(new Error(`MCP HTTP 收到非 JSON-RPC 2.0 消息: ${trimmed.slice(0, 120)}`));
      }
    }
  };

  const buildHeaders = (accept: string, withContentType: boolean): Record<string, string> => ({
    ...(options.headers ?? {}),
    Accept: accept,
    'MCP-Protocol-Version': protocolVersion,
    ...(withContentType ? { 'Content-Type': 'application/json' } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  });

  const maybeOpenEventStream = () => {
    if (!options.openEventStream || sseTask || closed) {
      return;
    }
    sseController = new AbortController();
    const signal = sseController.signal;
    sseTask = (async () => {
      try {
        const res = await doHttp(options.url, {
          method: 'GET',
          headers: buildHeaders('text/event-stream', false),
          signal,
        });
        if (!res.ok || !res.body) {
          return;
        }
        const contentType = res.headers.get('content-type') ?? '';
        if (!contentType.toLowerCase().includes('text/event-stream')) {
          return;
        }
        await consumeSseStream(res.body, (data) => {
          try {
            dispatchPayload(data);
          } catch (err) {
            transport.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        });
      } catch (err) {
        if (!signal.aborted && !closed) {
          transport.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
  };

  const transport: McpTransport = {
    async start() {
      if (lifetime.signal.aborted) {
        lifetime = new AbortController();
      }
      started = true;
      closed = false;
    },

    async send(message: JsonRpcRequest | JsonRpcNotification, signal?: AbortSignal) {
      if (!started || closed) {
        throw new Error('MCP HTTP transport is not started');
      }
      const res = await doHttp(options.url, {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
        headers: buildHeaders('application/json, text/event-stream', true),
        body: JSON.stringify(message),
      });

      const returnedSessionId = res.headers.get('mcp-session-id');
      if (returnedSessionId) {
        sessionId = returnedSessionId;
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`MCP HTTP ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
      }

      if (res.status === 202) {
        if ('method' in message && message.method === 'notifications/initialized') {
          maybeOpenEventStream();
        }
        return;
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        if (res.body) {
          await consumeSseStream(res.body, (data) => {
            try {
              dispatchPayload(data);
            } catch (err) {
              transport.onError?.(err instanceof Error ? err : new Error(String(err)));
            }
          });
        } else {
          const text = await res.text();
          for (const line of text.split(/\r?\n/)) {
            if (line.startsWith('data:')) {
              dispatchPayload(line.slice(5).trimStart());
            }
          }
        }
      } else {
        const text = await res.text();
        if (text.trim()) {
          dispatchPayload(text);
        }
      }

      if ('method' in message && message.method === 'notifications/initialized') {
        maybeOpenEventStream();
      }
    },

    async close() {
      if (closed) {
        return;
      }
      closed = true;
      started = false;
      lifetime.abort();
      sseController?.abort();
      sseController = null;
      if (sseTask) {
        await sseTask;
        sseTask = null;
      }
      const activeSession = sessionId;
      sessionId = undefined;
      if (activeSession) {
        const res = await doHttp(options.url, {
          method: 'DELETE',
          headers: { ...options.headers, 'MCP-Protocol-Version': protocolVersion, 'Mcp-Session-Id': activeSession },
        });
        if (!res.ok && res.status !== 405 && res.status !== 404) {
          throw new Error('MCP DELETE HTTP ' + res.status);
        }
      }
      transport.onClose?.();
    },
  };

  return transport;
}
