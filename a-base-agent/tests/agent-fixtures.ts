import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { Express } from 'express';
import { z } from 'zod';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { ModelRequest, ToolDefinition } from '#agent/protocol/types.ts';
import { AgentRuntime, type AgentRuntimeConfig } from '#agent/runtime/loop/agent-loop.ts';
import { AgentService, type AgentServiceConfig } from '#agent/application/service/agent-service.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { listenOnAvailablePort } from '#server/http-listener.ts';

export interface TestState {
  counter: number;
}

export function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

/** 离线测试模型，可按需保留实际请求的快照。 */
export function recordingModel(requests?: ModelRequest[]) {
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      requests?.push(structuredClone(request));
      yield { type: 'text_delta', delta: '好的' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
    },
  };
  return { key: 'main', modelId: 'test', protocol: adapter.protocol, adapter };
}

export async function createServiceFixture(
  adapter: ModelAdapter,
  approvalTimeoutMs = 1000,
  tools: ToolDefinition<any, TestState>[] = [],
  options: Partial<
    Pick<
      AgentServiceConfig<TestState>,
      'compactionTimeoutMs' | 'compactionTimeouts' | 'compactionSystemPrompt' | 'hooks' | 'blobStore'
    >
  > & { runtime?: Partial<AgentServiceConfig<TestState>['runtime']> } = {}
) {
  const { runtime, ...serviceOptions } = options;
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession('service-test', { counter: 0 });
  await repo.ensureSession('other-session', { counter: 0 });
  const service = new AgentService({
    ...serviceOptions,
    repo,
    createInitialState: () => ({ counter: 0 }),
    approvalTimeoutMs,
    resolveModel: () => ({ adapter, model: 'test-model', reasoningEffort: 'off' }),
    runtime: {
      tools,
      sleepFn: async () => {},
      buildSystemPrompts: () => [{ text: 'Test service' }],
      ...runtime,
    },
  });
  return { repo, service };
}

export async function createRuntimeFixture(
  options: Omit<AgentRuntimeConfig<TestState>, 'repo' | 'model' | 'tools' | 'buildSystemPrompts'> &
    Partial<Pick<AgentRuntimeConfig<TestState>, 'model' | 'tools' | 'buildSystemPrompts'>>,
  sessionId = 'runtime-test'
) {
  const repo = new SqliteSessionRepository<TestState>(':memory:');
  await repo.ensureSession(sessionId, { counter: 0 });
  const runtime = new AgentRuntime({ model: 'test', tools: [], buildSystemPrompts: () => [], ...options, repo });
  return { repo, runtime, sessionId };
}

export function approvalAdapter(): ModelAdapter {
  let turn = 0;
  return {
    protocol: 'chat',
    async *stream() {
      if (++turn === 1) {
        yield { type: 'tool_call_done', id: 'approval-call', name: 'approved_increment', input: {} };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      } else {
        yield { type: 'text_delta', delta: 'Finished' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      }
    },
  };
}

export const approvedIncrement: ToolDefinition<Record<string, never>, TestState> = {
  name: 'approved_increment',
  description: 'Approval-gated state update',
  inputSchema: z.object({}),
  requiresApproval: true,
  async execute(_input, context) {
    await context.updateState((state) => ({ counter: state.counter + 1 }));
    return { content: [{ type: 'text', text: 'Incremented' }] };
  },
};

export async function appendFixtureTurn(repo: SqliteSessionRepository<TestState>, turn: number): Promise<void> {
  for (const role of ['user', 'assistant'] as const) {
    await repo.appendMessage({
      id: `${role}-${turn}`,
      sessionId: 'service-test',
      role,
      createdAt: turn,
      content: [{ type: 'text', text: `${role} turn ${turn}` }],
    });
  }
}

export async function startHttpServer(app: Express) {
  // 某些系统的动态端口范围包含 fetch 禁止的端口（如 6000、10080），从安全范围选取并处理占用。
  const { server } = await listenOnAvailablePort(app, 20_000 + Math.floor(Math.random() * 10_000), '127.0.0.1');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, address };
}

export async function closeHttpServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

/** 脚本 CLI 集成测试：只由测试调用，收集机器输出并确保异常时清理子进程。 */
export async function runCliCommand(
  args: string[],
  body?: unknown,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
) {
  const child = spawn(process.execPath, ['src/cli/main.ts', ...args], {
    ...(options.env ? { env: options.env } : {}),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
  const watchdog = setTimeout(() => child.kill(), options.timeoutMs ?? 5000);
  try {
    return { exitCode: await closed, stdout, stderr };
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) {
      child.kill();
    }
  }
}
