/**
 * 轻量 MCP（Model Context Protocol）JSON-RPC 2.0 客户端。
 * 负责握手（initialize / initialized）、分页 tools/list、tools/call、取消通知与 list_changed 订阅。
 */
import { DEFAULT_MCP_PROTOCOL_VERSION } from './transport.ts';
import type {
  JsonRpcMessage,
  McpCallToolResult,
  McpInitializeResult,
  McpToolDescriptor,
  McpTransport,
} from './types.ts';

export interface McpClientOptions {
  transport: McpTransport;
  clientInfo?: { name: string; version: string };
  protocolVersion?: string;
  requestTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  cleanup: () => void;
}

export class McpClient {
  private readonly transport: McpTransport;
  private readonly clientInfo: { name: string; version: string };
  private readonly protocolVersion: string;
  private readonly requestTimeoutMs: number;
  private nextId = 1;
  private pending = new Map<string, PendingRpc>();
  private listChangedListeners = new Set<() => void>();
  private errorListeners = new Set<(err: Error) => void>();
  private connected = false;
  private closed = false;
  private serverInfo?: McpInitializeResult['serverInfo'];

  constructor(options: McpClientOptions) {
    this.transport = options.transport;
    this.clientInfo = options.clientInfo ?? { name: 'a-base-agent', version: '0.0.0' };
    this.protocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  isConnected(): boolean {
    return this.connected && !this.closed;
  }

  getServerInfo(): McpInitializeResult['serverInfo'] {
    return this.serverInfo;
  }

  onToolsListChanged(listener: () => void): () => void {
    this.listChangedListeners.add(listener);
    return () => this.listChangedListeners.delete(listener);
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  async connect(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.connected) {
      return { protocolVersion: this.protocolVersion, serverInfo: this.serverInfo };
    }
    this.closed = false;
    this.transport.onMessage = (msg) => this.handleMessage(msg);
    this.transport.onError = (err) => this.emitError(err);
    this.transport.onClose = () => this.handleClose();

    await this.transport.start();
    try {
      const result = (await this.request(
        'initialize',
        {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: this.clientInfo,
        },
        signal
      )) as McpInitializeResult;
      if (result?.protocolVersion !== this.protocolVersion) {
        throw new Error('MCP 初始化未协商到受支持的协议版本');
      }
      this.serverInfo = result.serverInfo;
      await this.transport.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      this.connected = true;
      return result;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolDescriptor[]> {
    if (!this.connected) {
      throw new Error('MCP client is not connected');
    }
    const all: McpToolDescriptor[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (true) {
      const response = (await this.request('tools/list', cursor !== undefined ? { cursor } : {}, signal)) as {
        tools?: McpToolDescriptor[];
        nextCursor?: string;
      };

      if (!Array.isArray(response?.tools)) {
        throw new Error('MCP tools/list 缺少工具清单');
      }
      all.push(...response.tools);
      const next = response.nextCursor;
      if (!next) {
        break;
      }
      if (typeof next !== 'string' || seenCursors.has(next)) {
        throw new Error('MCP tools/list 分页游标无效');
      }
      seenCursors.add(next);
      cursor = next;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallToolResult> {
    if (!this.connected) {
      throw new Error('MCP client is not connected');
    }
    const result = (await this.request('tools/call', { name, arguments: args }, signal, true)) as McpCallToolResult;
    if (!Array.isArray(result?.content)) {
      throw new Error(`MCP 工具 "${name}" 返回的 content 无效`);
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.connected = false;
    this.rejectAllPending(new Error('MCP client closed'));
    await this.transport.close();
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    sendCancelNotification = false
  ): Promise<unknown> {
    if (this.closed) {
      throw new Error('MCP client is closed');
    }
    if (signal?.aborted) {
      throw new Error(`MCP request "${method}" aborted before send`);
    }

    const id = this.nextId++;
    const key = String(id);

    return await new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        const entry = this.pending.get(key);
        if (!entry) {
          return;
        }
        this.pending.delete(key);
        entry.cleanup();
        if (sendCancelNotification && !this.closed) {
          void this.transport
            .send({
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId: id, reason: 'cancelled' },
            })
            .catch((err) => this.emitError(err));
        }
        reject(new Error(`MCP request "${method}" aborted`));
      };

      const requestController = new AbortController();
      const cleanup = () => {
        requestController.abort();
        if (timer) {
          clearTimeout(timer);
        }
        signal?.removeEventListener('abort', onAbort);
      };

      if (this.requestTimeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(key);
          if (!entry) {
            return;
          }
          this.pending.delete(key);
          entry.cleanup();
          reject(new Error(`MCP request "${method}" timed out after ${this.requestTimeoutMs}ms`));
        }, this.requestTimeoutMs);
        timer.unref();
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(key, { resolve, reject, cleanup });

      this.transport
        .send(
          {
            jsonrpc: '2.0',
            id,
            method,
            params,
          },
          requestController.signal
        )
        .catch((err) => {
          const entry = this.pending.get(key);
          if (!entry) {
            return;
          }
          this.pending.delete(key);
          entry.cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  private handleMessage(message: JsonRpcMessage): void {
    // JSON-RPC Response
    if ('id' in message && message.id !== undefined && ('result' in message || 'error' in message)) {
      const key = String(message.id);
      const entry = this.pending.get(key);
      if (!entry) {
        return;
      }
      this.pending.delete(key);
      entry.cleanup();
      if ('error' in message && message.error) {
        entry.reject(new Error(`MCP error (${message.error.code}): ${message.error.message}`));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // JSON-RPC Notification
    if ('method' in message && !('id' in message)) {
      if (message.method === 'notifications/tools/list_changed') {
        for (const listener of this.listChangedListeners) {
          try {
            listener();
          } catch (err) {
            this.emitError(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
    }
  }

  private handleClose(): void {
    this.connected = false;
    this.rejectAllPending(new Error('MCP transport closed'));
  }

  private rejectAllPending(error: Error): void {
    for (const [key, entry] of this.pending) {
      this.pending.delete(key);
      entry.cleanup();
      entry.reject(error);
    }
  }

  private emitError(err: Error): void {
    if (!this.errorListeners.size) {
      console.error('[MCP]', err);
    }
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }
}
