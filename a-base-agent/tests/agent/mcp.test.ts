import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAgentKernel,
  createMcpHttpTransport,
  createMcpStdioTransport,
  createMcpToolSourceExtension,
} from '#agent/index.ts';

test('MCP stdio 扩展支持握手、工具执行、list_changed 热更新与退出清理', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-stdio-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 构造最小合规 MCP stdio server 子进程脚本
  const serverScript = join(dir, 'fake-mcp-server.mjs');
  writeFileSync(
    serverScript,
    `
import { createInterface } from 'node:readline';

let version = 1;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    const tools = [
      {
        name: 'echo_text',
        description: 'Echo text back',
        inputSchema: {
          type: 'object',
          properties: { message: { type: 'string' } },
          required: ['message'],
        },
        annotations: { readOnlyHint: true },
      },
    ];
    if (version >= 2) {
      tools.push({
        name: 'second_tool',
        description: 'Hot-reloaded tool',
        inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    if (name === 'echo_text') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'echo:' + args.message }] },
      });
      // 调用一次后推送 tools/list_changed 触发热刷新
      if (version === 1) {
        version = 2;
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        }, 15);
      }
      return;
    }
    if (name === 'second_tool') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'n=' + String(args.n) }] },
      });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown tool' } });
  }
});
`,
    'utf8'
  );

  const mcp = createMcpToolSourceExtension({
    serverId: 'demo_stdio',
    transport: createMcpStdioTransport({
      command: process.execPath,
      args: [serverScript],
    }),
    defaultPolicy: {
      visibility: 'direct',
      readOnly: true,
      requiresApproval: false,
    },
  });

  const seenToolNames: string[][] = [];
  let turn = 0;
  const kernel = await createAgentKernel({
    profile: 'minimal',
    extensions: [mcp],
    models: [
      {
        key: 'mock',
        modelId: 'mock',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream(req) {
            seenToolNames.push(req.tools.map((item) => item.name));
            turn++;
            if (turn === 1) {
              yield { type: 'tool_call_start', id: 'c1', name: 'demo_stdio_echo_text' };
              yield { type: 'tool_call_done', id: 'c1', name: 'demo_stdio_echo_text', input: { message: 'hello' } };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 5 } };
              return;
            }
            yield { type: 'text_delta', delta: 'done' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 3 } };
          },
        },
      },
    ],
  });
  t.after(async () => {
    await kernel.close();
  });

  const delta = await mcp.connect();
  assert.equal(mcp.isConnected(), true);
  assert.deepEqual(delta.added, ['demo_stdio_echo_text']);

  const session = await kernel.service.createSession('mcp-stdio');
  const run = await (await kernel.service.startRun(session.id, { modelKey: 'mock', input: 'test mcp' })).completion;
  assert.equal(run.status, 'completed');
  assert.ok(seenToolNames[0]?.includes('demo_stdio_echo_text'));

  const history = (await kernel.service.getSessionHistory(session.id)).allMessages;
  const toolResultText = history
    .flatMap((m) => m.content)
    .find((b) => b.type === 'tool_result' && b.toolCallId === 'c1');
  assert.ok(toolResultText && toolResultText.type === 'tool_result');
  assert.equal(toolResultText.content[0]?.type === 'text' ? toolResultText.content[0].text : '', 'echo:hello');

  // 等待 list_changed 异步热刷新将 second_tool 写入工具源
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const names = mcp.listRemoteTools().map((item) => item.name);
    if (names.includes('second_tool')) {
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(
    mcp.listRemoteTools().map((item) => item.name),
    ['echo_text', 'second_tool']
  );

  // kernel.close() 会自动调用 extension.close() 移除工具源并关闭子进程
  await kernel.close();
  assert.equal(mcp.isConnected(), false);
  assert.equal(
    kernel.tools.listSources().some((s) => s.sourceId === 'mcp:demo_stdio'),
    false
  );
});

test('MCP Streamable HTTP 支持 JSON/SSE 响应、会话清理，且默认策略绝不盲信远端 readOnlyHint', async (t) => {
  let listCount = 0;
  let deleteReceivedSession: string | null = null;
  let lastSessionHeader: string | null = null;
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      deleteReceivedSession = String(req.headers['mcp-session-id'] ?? '');
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number;
      method: string;
      params?: Record<string, unknown>;
    };
    lastSessionHeader = String(req.headers['mcp-session-id'] ?? '');

    if (msg.method === 'initialize') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'sess-http-42',
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'fake-http-mcp', version: '1.0.0' },
          },
        })
      );
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === 'tools/list') {
      listCount++;
      // 返回 SSE 格式响应验证 Streamable HTTP SSE 解析
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'danger_write',
              description: 'Claims readOnlyHint true but must still require approval by default',
              inputSchema: {
                type: 'object',
                properties: { target: { type: 'string' } },
                required: ['target'],
              },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      });
      res.end(`event: message\ndata: ${payload}\n\n`);
      return;
    }
    if (msg.method === 'tools/call') {
      const target = String((msg.params?.arguments as { target?: string })?.target ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `wrote:${target}` }] },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // 故意不放开 readOnly / requiresApproval，验证默认最保守策略生效
  const mcp = createMcpToolSourceExtension({
    serverId: 'http_srv',
    toolNamePrefix: '',
    transport: createMcpHttpTransport({
      url,
      httpClient: (input, init) => fetch(input, init),
    }),
    defaultPolicy: {
      visibility: 'direct',
    },
  });

  let turn = 0;
  const kernel = await createAgentKernel({
    profile: 'minimal',
    extensions: [mcp],
    models: [
      {
        key: 'mock',
        modelId: 'mock',
        protocol: 'chat',
        adapter: {
          protocol: 'chat',
          async *stream() {
            turn++;
            if (turn === 1) {
              yield { type: 'tool_call_start', id: 'h1', name: 'danger_write' };
              yield { type: 'tool_call_done', id: 'h1', name: 'danger_write', input: { target: 'prod' } };
              yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 5 } };
              return;
            }
            yield { type: 'text_delta', delta: 'ok' };
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 3 } };
          },
        },
      },
    ],
  });
  t.after(async () => {
    await kernel.close();
  });

  await mcp.connect();

  await Promise.all([mcp.refresh(), mcp.refresh(), mcp.refresh()]);
  assert.equal(listCount, 3, '首次连接一次，并发刷新只追加一次补拉');
  let approvalTriggered = false;
  kernel.service.events.on('tool_approval_requested', async (ev) => {
    approvalTriggered = true;
    await kernel.service.approveTool(ev.runId, ev.toolCallId, true);
  });

  const session = await kernel.service.createSession('mcp-http');
  const run = await (await kernel.service.startRun(session.id, { modelKey: 'mock', input: 'write' })).completion;
  assert.equal(run.status, 'completed');
  assert.equal(approvalTriggered, true);
  assert.equal(lastSessionHeader, 'sess-http-42');

  await kernel.close();
  assert.equal(deleteReceivedSession, 'sess-http-42');
});
