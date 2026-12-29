/**
 * Agent HTTP/SSE 路由装配入口：汇总 src/server/routes/ 下各资源组子路由并导出统一错误处理中间件。
 */
import express from 'express';
import type { Router } from 'express';
import type { AgentService, PublicSubagentDefinition } from '#agent/index.ts';
import { agentErrorHandler } from './routes/error-handler.ts';
import { createEventsRouter } from './routes/events.ts';
import { createMediaRouter, createSubagentsRouter } from './routes/misc.ts';
import { createRunsRouter } from './routes/runs.ts';
import { createSessionsRouter } from './routes/sessions.ts';
import { createTasksRouter } from './routes/tasks.ts';
import { createTracesRouter } from './routes/traces.ts';
import type { SseOptions } from './routes/sse.ts';

export { agentErrorHandler };

/** 创建可独立挂载的 Agent Express Router，便于嵌入既有 Express 应用或子路径。 */
export function createAgentRouter<TState>(
  service: AgentService<TState>,
  traceDir?: string,
  options: { includeErrorHandler?: boolean; listSubagents?: () => PublicSubagentDefinition[]; sse?: SseOptions } = {}
): Router {
  const router = express.Router();
  if (options.listSubagents) {
    router.use(createSubagentsRouter(options.listSubagents));
  }
  router.use(createRunsRouter(service));
  router.use(createSessionsRouter(service));
  if (service.isBackgroundTasksEnabled()) {
    router.use(createTasksRouter(service));
  }
  router.use(createMediaRouter(service));
  router.use(createTracesRouter(service, traceDir));
  router.use(createEventsRouter(service, options.sse));
  if (options.includeErrorHandler) {
    router.use(agentErrorHandler);
  }
  return router;
}
