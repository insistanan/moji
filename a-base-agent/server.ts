/**
 * 服务进程入口：负责依赖组装（SQLite 仓库、模型配置、AgentService、JSONL 追踪）、Express 路由挂载、
 * 通用宿主工具通道，以及 SIGINT/SIGTERM 下的有序关闭。服务仅提供 API 与 SSE。
 * 不包含业务逻辑：HTTP/SSE 协议转换位于 src/server/，会话调度统一经过 AgentService。
 */
// 必须排在最前，确保后续模块在求值时即可读取 .env 中的变量
import 'dotenv/config';
import express from 'express';
import type { Server } from 'node:http';
import { homedir } from 'node:os';

// 宿主装配只依赖底座对外承诺的稳定 API（#agent/index.ts），不直接引用底座内部模块路径。
import {
  attachAgentTraceListener,
  BlobStore,
  FallbackBlobStore,
  createAgentKernel,
  createBuiltinModes,
  JsonModeStore,
  ModelsStore,
  resolveModelTarget,
  type JsonlTraceHandle,
} from '#agent/index.ts';

import { agentErrorHandler, createAgentRouter } from '#server/agent-routes.ts';
import { createApiTokenAuthMiddleware } from '#server/auth-middleware.ts';
import {
  isLoopbackHost,
  listenOnAvailablePort,
  readJsonBodyLimit,
  readServerHost,
  readServerPort,
} from '#server/http-listener.ts';
import { createModeRouter } from '#server/mode-routes.ts';
import { registerModelRoutes } from '#server/model-routes.ts';
import { createSkillRouter } from '#server/routes/skills.ts';
import { readServerStorage } from '#server/storage-config.ts';
import { createToolHostRouter } from '#server/tool-host-routes.ts';

/** 组装依赖并启动 HTTP 服务；异常由文件末尾的 catch 记录并设置退出码。 */
async function startServer(): Promise<void> {
  // 默认监听 127.0.0.1，避免未鉴权时对外暴露
  const host = readServerHost();
  let port = readServerPort();
  const jsonBodyLimit = readJsonBodyLimit();
  const apiToken = process.env.AGENT_API_TOKEN?.trim() || undefined;
  const storageConfig = readServerStorage();
  const modelsPath = process.env.AGENT_MODELS_PATH ?? './config/models.json';
  const modesPath = process.env.AGENT_MODES_PATH ?? './config/modes.json';
  const blobsDir = process.env.AGENT_BLOBS_DIR ?? './data/blobs';
  const traceDir = process.env.DEBUG_TRACE_DIR ?? './traces';
  const traceEnabled = process.env.AGENT_TRACE_ENABLED === 'true';
  const subagentModelKey = process.env.AGENT_SUBAGENT_MODEL_KEY?.trim();
  const subagentFallbackModelKey = process.env.AGENT_SUBAGENT_FALLBACK_MODEL_KEY?.trim();

  const modelsStore = new ModelsStore(modelsPath);
  modelsStore.ensureExists();
  const legacyBlobs = process.env.AGENT_LEGACY_BLOBS_DIR;
  const blobStore = legacyBlobs
    ? new FallbackBlobStore(new BlobStore(blobsDir), new BlobStore(legacyBlobs))
    : new BlobStore(blobsDir);
  const modeStore = new JsonModeStore(modesPath);

  const kernel = await createAgentKernel({
    skillRoots: process.env.AGENT_SKILL_ROOTS?.split(process.platform === 'win32' ? ';' : ':').filter(Boolean) ?? [
      homedir() + '/.agents/skills',
    ],
    ...storageConfig,
    models: (selection) => resolveModelTarget(modelsStore, selection),
    blobStore,
    modeStore,
    createInitialState: () => ({}),
    remoteTools: true,
    governance: { enableQuestions: true },
    autoCompact: { enabled: true },
    builtinModes: createBuiltinModes(),
    defaultModeId: 'ask',
    subagents: {
      modeId: 'ask',
      toolNames: [],
      maxDepth: 2,
      // 未单独指定模型时，子代理沿用主会话的模型选择。
      model: subagentModelKey ? { modelKey: subagentModelKey } : undefined,
      fallbackModel: subagentFallbackModelKey ? { modelKey: subagentFallbackModelKey } : undefined,
    },
  });
  const { service } = kernel;
  let traces: JsonlTraceHandle | undefined;
  let httpServer: Server | undefined;

  // 启动失败与信号退出共用清理流程；各步骤失败仍继续清理，并保留所有错误。
  const closeResources = async (): Promise<void> => {
    const failures: unknown[] = [];
    if (httpServer?.listening) {
      const listeningServer = httpServer;
      try {
        await new Promise<void>((resolve, reject) => {
          listeningServer.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
          // 先停止接受连接，再断开包括 SSE 在内的现有连接。
          listeningServer.closeAllConnections();
        });
      } catch (error) {
        failures.push(error);
      }
    }
    // 内核关闭期间仍保留追踪订阅，记录运行与压缩的收尾事件。
    try {
      await kernel.close({ preservePendingApprovals: true });
    } catch (error) {
      failures.push(error);
    }
    try {
      traces?.unsubscribe();
    } catch (error) {
      failures.push(error);
    }
    try {
      await traces?.flush();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) {
      throw new AggregateError(failures, '服务资源关闭失败');
    }
  };

  try {
    traces = traceEnabled ? attachAgentTraceListener(service.events, traceDir) : undefined;
    const app = express();

    app.use(createApiTokenAuthMiddleware(apiToken));
    app.use(express.json({ limit: jsonBodyLimit }));
    // 仅传主库类型，避免暴露连接串和迁移来源
    registerModelRoutes(app, modelsStore, storageConfig.storage.kind);
    app.use(
      createAgentRouter(service, traceEnabled ? traceDir : undefined, { listSubagents: () => kernel.listSubagents() })
    );
    app.use(createToolHostRouter(kernel.remoteTools));
    app.use(createSkillRouter(kernel.skills));
    app.use(createModeRouter(kernel.modeManager));
    app.use(agentErrorHandler);

    const listening = await listenOnAvailablePort(app, port, host);
    httpServer = listening.server;
    port = listening.port;
  } catch (error) {
    try {
      await closeResources();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], '服务启动失败，且资源清理失败', { cause: error });
    }
    throw error;
  }

  // 防止重复执行关闭流程，多次信号只生效一次
  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    await closeResources();
  };
  // 使用 once：第一次信号走优雅关闭，之后再按 Ctrl+C 将直接退出进程
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown().catch((error) => {
        console.error('服务关闭失败：', error);
        process.exitCode = 1;
      });
    });
  }
  if (!isLoopbackHost(host) && !apiToken) {
    console.warn(
      `[安全提示] 服务已监听在非回环地址 ${host} 且未设置 AGENT_API_TOKEN，请确保仅处于受信任内网或配置鉴权。`
    );
  }
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Agent 服务已启动：http://${displayHost}:${port}`);
}

// 启动失败时记录错误并以非零退出码结束
startServer().catch((error) => {
  console.error('服务启动失败：', error);
  process.exitCode = 1;
});
