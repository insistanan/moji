/** Go 宿主专属装配：领域工具反向调用宿主，模型配置完全由宿主直传。 */
import 'dotenv/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  BlobStore,
  createBuiltinModes,
  createAgentKernel,
  createMcpHttpTransport,
  createMcpToolSourceExtension,
  createPassthroughModelResolver,
  type ModelSelection,
  SqliteSessionRepository,
} from '#agent/index.ts';
import { agentErrorHandler, asyncRoute, createAgentRouter, createSkillRouter } from '#server/index.ts';
import { HOST_CALLBACK_TOKEN, HOST_CALLBACK_URL, SIDECAR_HOST, SIDECAR_PORT, envInt } from './config.ts';
import { registerConversationHints } from './conversation-hints.ts';
import { createWorkspaceTools } from './workspace-tools.ts';
import { registerMessageImages, uploadAliases } from './message-images.ts';
import { buildHostEnvironmentPrompt, HOST_BASE_SYSTEM_PROMPT, SIDE_SESSION_CONTEXT_PROMPT } from './prompts.ts';
import { hostEnvironment } from './host-environment.ts';

function createWorkspaceMcp() {
  const url = process.env.GO_MCP_URL;
  return url
    ? createMcpToolSourceExtension<Record<string, unknown>>({
        serverId: 'workspace',
        transport: createMcpHttpTransport({
          url,
          httpClient: (input, init) => fetch(input, { ...init, redirect: 'error' }),
        }),
        onRefreshError: (error) => console.error('MCP 工具刷新失败', error),
      })
    : undefined;
}

async function workspaceContext(repo: SqliteSessionRepository, id: string) {
  const session = await repo.getSession(id);
  let current = id;
  let record = session;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const next = record?.subagent?.rootSessionId ?? record?.side?.rootSessionId;
    if (!next || next === current) {
      return { session, workspaceSessionId: current };
    }
    current = next;
    record = await repo.getSession(current);
  }
  throw new Error('会话的工作区归属存在循环引用');
}

async function createSidecarRuntime(repo: SqliteSessionRepository, blobStore: BlobStore) {
  // 配置缺失显式报错，不创建或读取底座测试模型目录。
  const resolveModel = createPassthroughModelResolver();
  const runRequest = new AsyncLocalStorage<{ sessionId: string; structured: boolean; uploadCount?: number }>();
  const approvalModel = new AsyncLocalStorage<{ primary?: ModelSelection; fallback?: ModelSelection }>();
  const mcp = createWorkspaceMcp();
  const workspaceTools = createWorkspaceTools(async (id) => (await workspaceContext(repo, id)).workspaceSessionId);

  const kernel = await createAgentKernel({
    repo,
    skillRoots: process.env.AGENT_SKILL_ROOTS?.split(delimiter).filter(Boolean) ?? [
      join(homedir(), '.agents', 'skills'),
      fileURLToPath(new URL('../skills', import.meta.url)),
    ],
    skillScanIntervalMs: envInt('AGENT_SKILL_SCAN_MS'),
    blobStore,
    extensions: mcp ? [mcp] : [],
    governance: {
      enableToolOutputRead: true,
      enableQuestions: true,
      questionPolicy: {
        timeoutMs: 30 * 60_000,
        defaultAnswer: '用户没有给出建议',
        description:
          '仅当前任务必须等待用户决定才能继续时使用，完整回答后的可选方向无需等待。给出 2–6 个具体选项，推荐项排在首位并说明原因。multiple=true 允许多选。收到“用户没有给出建议”后按已有信息继续，不能视为授权。',
      },
    },
    models(selection) {
      // 重启恢复审批时仓储不保留密钥，只允许复用本次审批携带的同通道密钥。
      const current = approvalModel.getStore();
      if (!selection.apiKey && current) {
        const match = [current.primary, current.fallback].find(
          (candidate) =>
            candidate?.apiKey &&
            candidate.protocol === selection.protocol &&
            candidate.baseUrl === selection.baseUrl &&
            candidate.model === selection.model
        );
        if (match?.apiKey) {
          return resolveModel({ ...selection, apiKey: match.apiKey });
        }
      }
      return resolveModel(selection);
    },
    createInitialState: () => ({}),
    autoCompact: { enabled: true },
    tools: workspaceTools,
    defaultModeId: 'code',
    modes: createBuiltinModes(),
    subagents: {
      modeId: 'ask',
      toolNames: ['glob', 'grep', 'read_file'],
      maxDepth: 2,
    },
    baseSystemPrompt: HOST_BASE_SYSTEM_PROMPT,
    buildDynamicContext: async (_, meta) => {
      if (!meta) {
        return;
      }
      const { session, workspaceSessionId } = await workspaceContext(repo, meta.sessionId);
      const info = await hostEnvironment(workspaceSessionId, meta.runId);
      const sideNote = session?.side ? `\n${SIDE_SESSION_CONTEXT_PROMPT}` : '';
      const request = runRequest.getStore();
      if (!info.webOnly || !request || request.sessionId !== meta.sessionId || request.structured) {
        return buildHostEnvironmentPrompt(info) + sideNote;
      }
      if (!session || session.systemPrompt?.trim()) {
        return buildHostEnvironmentPrompt(info) + sideNote;
      }
      const starting =
        meta.turnIndex === 0 && request.uploadCount !== undefined
          ? { runId: meta.runId, count: request.uploadCount }
          : undefined;
      const aliases = uploadAliases(await repo.getActiveBranchMessages(meta.sessionId), starting);
      return buildHostEnvironmentPrompt(info, true, aliases) + sideNote;
    },
    approvalTimeoutMs: envInt('AGENT_APPROVAL_TIMEOUT_MS', 0),
    compactionTimeoutMs: envInt('AGENT_COMPACTION_TIMEOUT_MS'),
    compactionTimeouts: {
      manualMs: envInt('AGENT_COMPACTION_MANUAL_TIMEOUT_MS'),
      automaticMs: envInt('AGENT_COMPACTION_AUTO_TIMEOUT_MS'),
      shadowMs: envInt('AGENT_COMPACTION_SHADOW_TIMEOUT_MS'),
      firstOutputMs: envInt('AGENT_COMPACTION_FIRST_OUTPUT_TIMEOUT_MS'),
      idleMs: envInt('AGENT_COMPACTION_IDLE_TIMEOUT_MS'),
    },
    runtimeOptions: {
      // 正常交互对话不限制总时长、累计 token 与人工审批等待时间（0 表示不限制）；
      // 若需为自动化批处理兜底，可通过环境变量显式配置。
      modelTimeoutMs: envInt('AGENT_MODEL_TIMEOUT_MS', 0),
      maxRunDurationMs: envInt('AGENT_MAX_RUN_DURATION_MS', 0),
      maxTotalTokens: envInt('AGENT_MAX_TOTAL_TOKENS', 0),
    },
  });
  return { repo, blobStore, kernel, mcp, runRequest, approvalModel };
}

type SidecarRuntime = Awaited<ReturnType<typeof createSidecarRuntime>>;

function registerRequestContext(app: express.Express, { runRequest, approvalModel }: SidecarRuntime) {
  app.post(['/api/sessions/:id/runs', '/api/sessions/:id/interrupt'], (req, _res, next) => {
    const body = req.body;
    const uploadCount = body?.existingUserMessageId
      ? undefined
      : Array.isArray(body?.attachments)
        ? body.attachments.length
        : 0;
    runRequest.run({ sessionId: req.params.id, structured: body?.outputSchema !== undefined, uploadCount }, () =>
      next()
    );
  });
  app.post('/api/runs/:runId/approve', (req, _res, next) => {
    approvalModel.run({ primary: req.body?.approvalModel, fallback: req.body?.fallbackModel }, () => next());
  });
}

function registerModeRoutes(app: express.Express, { kernel, repo, mcp }: SidecarRuntime) {
  app.post(
    '/api/sessions/:id/mode',
    asyncRoute(async (req, res) => {
      const sessionId = req.params.id;
      const toModeId = req.body.mode;
      if (typeof toModeId !== 'string' || !kernel.getMode(toModeId)) {
        res.status(400).json({ error: '模式不存在' });
        return;
      }
      await kernel.service.runWhileSessionIdle(sessionId, async () => {
        const { activeModeId: fromModeId } = await kernel.getBranchGovernanceState(sessionId);
        if (fromModeId === toModeId) {
          return;
        }
        const id = crypto.randomUUID();
        const modeSwitch = { fromModeId, toModeId, reason: '用户切换' };
        await repo.appendMessage({
          sessionId,
          id,
          role: 'tool',
          createdAt: Date.now(),
          content: [
            {
              type: 'tool_result',
              toolName: 'switch_mode',
              toolCallId: id,
              isError: false,
              content: [],
              governanceDelta: { activeModeId: toModeId, modeSwitch },
            },
          ],
        });
        await kernel.service.notifyGovernanceEvent(sessionId, {
          type: 'mode_switched',
          sessionId,
          runId: id,
          ...modeSwitch,
        });
      });
      res.json({ activeModeId: toModeId });
    })
  );
  app.get(
    '/api/sessions/:id/capabilities',
    asyncRoute(async (req, res) => {
      const branch = await kernel.getBranchGovernanceState(req.params.id);
      const skills = kernel.skills.enabled(branch.activeModeId);
      res.json({
        modes: kernel.listModes().map(({ id, name, description }) => ({ id, name, description })),
        activeModeId: branch.activeModeId,
        skillCounts: { ...kernel.skills.counts(), loaded: branch.loadedSkills.size },
        skills: skills.map(({ name, category, description, recommendedTools }) => ({
          name,
          category,
          description,
          recommendedTools,
          loaded: branch.loadedSkills.has(name),
        })),
        sources: kernel.tools.listSources(),
        loadedTools: [...branch.loadedTools],
        subagents: kernel.listSubagents(),
        storage: 'SQLite',
        mcp: mcp ? { connected: mcp.isConnected(), sourceId: mcp.sourceId } : null,
      });
    })
  );
}

function createSidecarApp(runtime: SidecarRuntime) {
  const { kernel, repo, mcp, blobStore } = runtime;
  const app = express();
  app.use(express.json({ limit: Infinity }));
  registerConversationHints(app, repo, kernel);
  registerMessageImages(app, repo, blobStore);
  registerRequestContext(app, runtime);
  registerModeRoutes(app, runtime);
  app.get('/api/artifacts/:id', (req, res) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return res.status(400).json({ error: '无效的文本位置' });
    }
    const result = blobStore.readTextSlice(req.params.id, { offset, limit: 8000 });
    if (!result) {
      return res.status(404).json({ error: '未找到完整输出' });
    }
    return res.json(result);
  });
  if (mcp) {
    app.post(
      '/api/mcp/refresh',
      asyncRoute(async (_req, res) => {
        res.json(mcp.isConnected() ? await mcp.refresh() : await mcp.connect());
      })
    );
    void mcp.connect().catch((error) => console.error('MCP 连接失败', error));
  }
  app.use(createSkillRouter(kernel.skills));
  app.use(createAgentRouter(kernel.service));
  app.use(agentErrorHandler);
  return app;
}

function listen(app: express.Express, { kernel, repo }: SidecarRuntime) {
  const managed = process.env.GO_HOST_MANAGED === '1';
  const server = app.listen(SIDECAR_PORT, SIDECAR_HOST, () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('无法获取底座监听端口');
    }
    if (managed) {
      process.stdout.write(`GO_SIDECAR_READY ${address.port}\n`);
      return;
    }
    console.log(
      `[Go Sidecar] Agent substrate listening on http://${SIDECAR_HOST}:${address.port} (host callbacks -> ${HOST_CALLBACK_URL})`
    );
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) {
      return;
    }
    stopping = true;
    if (managed) {
      process.stdin.destroy();
    }

    try {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    } finally {
      try {
        await kernel.close({ preservePendingApprovals: true });
      } finally {
        await repo.close();
      }
    }
  };

  const stop = () => {
    void shutdown().catch((err) => {
      console.error('[Go Sidecar] Shutdown error:', err);
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (managed) {
    // Go 关闭管道或意外退出时，释放监听端口和存储。
    process.stdin.once('end', stop);
    process.stdin.resume();
  }
}

async function startSidecar(): Promise<void> {
  if (!HOST_CALLBACK_TOKEN) {
    throw new Error(
      '缺少宿主回调令牌，请创建 hosts/go-app/.callback-token，或设置与 Go 宿主相同的 HOST_CALLBACK_TOKEN'
    );
  }
  const repo = new SqliteSessionRepository(process.env.AGENT_DB_PATH ?? './data/go-sidecar.db');
  const blobStore = new BlobStore(process.env.AGENT_BLOBS_DIR ?? './data/blobs');
  const runtime = await createSidecarRuntime(repo, blobStore);
  listen(createSidecarApp(runtime), runtime);
}

startSidecar().catch((err) => {
  console.error('[Go Sidecar] Failed to start:', err);
  process.exitCode = 1;
});
