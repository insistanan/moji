#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  HttpAgentClient,
  AgentClientError,
  type ApprovalAction,
  type QuestionAnswer,
  type StartRunRequest,
  type CreateModelRequest,
  type UpdateModelRequest,
  type UpdateProtocolRequest,
  type ProtocolFamily,
  type CreateModeRequest,
  type UpdateModeRequest,
  type SessionApprovalMode,
} from '#agent/client/index.ts';
import { CLI_COMMANDS, renderCliHelp } from './help.ts';

class CliArgumentError extends Error {}

function output(data: unknown) {
  process.stdout.write(`${JSON.stringify(data)}\n`);
}

interface WaitConnection {
  server: string;
  apiToken?: string;
  signal: AbortSignal;
}

async function waitForRun(runId: string, timeoutMs: number, { server, apiToken, signal }: WaitConnection) {
  if (timeoutMs > 2_147_483_647) {
    throw new CliArgumentError('--timeout-ms 不能超过 2147483647');
  }
  const timedOut = () => {
    output({ runId, status: 'wait_timeout' });
    process.exitCode = 3;
  };
  if (timeoutMs === 0) {
    timedOut();
    return;
  }
  const deadlineController = new AbortController();
  const waitSignal = AbortSignal.any([signal, deadlineController.signal]);
  const waitClient = new HttpAgentClient(server, waitSignal, { apiToken });
  const timer = setTimeout(() => deadlineController.abort(new Error('等待运行超时')), timeoutMs);
  let connected = false;
  try {
    while (true) {
      const state = await waitClient.getRunState(runId).catch((error) => {
        // 首次连接失败直接报错；已连通后允许服务短暂重启，仍受原超时约束。
        if (!connected || waitSignal.aborted || !(error instanceof TypeError)) {
          throw error;
        }
        return undefined;
      });
      if (!state) {
        await delay(250, undefined, { signal: waitSignal });
        continue;
      }
      connected = true;
      if (reportWaitState(runId, state)) {
        return;
      }
      await delay(250, undefined, { signal: waitSignal });
    }
  } catch (error) {
    if (deadlineController.signal.aborted && !signal.aborted) {
      timedOut();
      return;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function reportWaitState(runId: string, state: Awaited<ReturnType<HttpAgentClient['getRunState']>>): boolean {
  const { run, pendingApproval } = state;
  if (run.status === 'failed' && run.error?.code === 'RUN_INTERRUPTED') {
    output({ runId, status: 'interrupted', error: run.error });
    process.exitCode = 1;
    return true;
  }
  if (['completed', 'failed', 'cancelled'].includes(run.status)) {
    output(run);
    process.exitCode = run.status === 'completed' ? 0 : 1;
    return true;
  }
  if (state.pendingQuestion) {
    output({ runId, status: 'waiting_question', question: state.pendingQuestion });
    process.exitCode = 3;
    return true;
  }
  if (pendingApproval) {
    output({ runId, status: 'waiting_approval', approval: pendingApproval });
    process.exitCode = 3;
    return true;
  }
  return false;
}

function parseCommand() {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        server: { type: 'string' },
        body: { type: 'string' },
        'model-key': { type: 'string' },
        protocol: { type: 'string' },
        model: { type: 'string' },
        'tool-call': { type: 'string' },
        decision: { type: 'string' },
        feedback: { type: 'string' },
        cursor: { type: 'string' },
        'timeout-ms': { type: 'string' },
        limit: { type: 'string' },
        run: { type: 'string' },
        type: { type: 'string', multiple: true },
      },
    });
  } catch {
    throw new CliArgumentError('命令参数无效');
  }
  return parsed;
}

function serverAddress(raw: string | undefined) {
  const server = raw ?? process.env.AGENT_SERVER_URL;
  if (!server) {
    throw new CliArgumentError('请指定 --server 或 AGENT_SERVER_URL');
  }
  try {
    const url = new URL(server);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error();
    }
  } catch {
    throw new CliArgumentError('服务地址必须是 HTTP/HTTPS URL');
  }
  return server;
}

function need(item: string | undefined, name: string): string {
  if (!item) {
    throw new CliArgumentError(`缺少 ${name}`);
  }
  return item;
}

async function readCommandBody<T>(raw: string | undefined, signal: AbortSignal): Promise<T> {
  let source = need(raw, '--body JSON 或 --body -');
  if (source === '-') {
    process.stdin.setEncoding('utf8');
    source = '';
    const stopReading = () => {
      process.stdin.destroy();
    };
    signal.addEventListener('abort', stopReading, { once: true });
    try {
      for await (const chunk of process.stdin) {
        source += chunk;
      }
    } finally {
      signal.removeEventListener('abort', stopReading);
    }
    signal.throwIfAborted();
  }
  try {
    const body: unknown = JSON.parse(source);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error();
    }
    return body as T;
  } catch {
    throw new CliArgumentError('请求体必须是有效的 JSON 对象');
  }
}

function integer(raw: string | undefined, defaultValue: number): number {
  if (raw === undefined) {
    return defaultValue;
  }
  const number = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(number) || number < 0) {
    throw new CliArgumentError('游标或超时必须是非负整数');
  }
  return number;
}

interface CommandContext {
  client: HttpAgentClient;
  action?: string;
  id?: string;
  value: (name: string) => string | undefined;
  readBody: <T = Record<string, unknown>>() => Promise<T>;
  connection: WaitConnection;
  types?: string[];
}

async function handleModelCommand({ client, action, id, readBody }: CommandContext) {
  if (action === 'list') {
    output(await client.getModels());
  } else if (action === 'create') {
    output(await client.createModel(await readBody<CreateModelRequest>()));
  } else if (action === 'update') {
    output(await client.updateModel(need(id, 'modelKey'), await readBody<UpdateModelRequest>()));
  } else if (action === 'delete') {
    output(await client.deleteModel(need(id, 'modelKey')));
  } else if (action === 'protocol-update') {
    output(
      await client.updateProtocol(need(id, 'protocol') as ProtocolFamily, await readBody<UpdateProtocolRequest>())
    );
  } else {
    throw new CliArgumentError('未知 models 命令；不支持默认模型');
  }
}

async function handleModeCommand({ client, action, id, readBody }: CommandContext) {
  if (action === 'list') {
    output(await client.listModes());
  } else if (action === 'get') {
    output(await client.getMode(need(id, 'modeId')));
  } else if (action === 'create') {
    output(await client.createMode(await readBody<CreateModeRequest>()));
  } else if (action === 'update') {
    output(await client.updateMode(need(id, 'modeId'), await readBody<UpdateModeRequest>()));
  } else if (action === 'delete') {
    output(await client.deleteMode(need(id, 'modeId')));
  } else {
    throw new CliArgumentError('未知 modes 命令');
  }
}

async function handleSessionCommand({ client, action, id, readBody }: CommandContext) {
  if (action === 'list') {
    output(await client.listSessions());
  } else if (action === 'get') {
    output(await client.getSession(need(id, 'sessionId')));
  } else if (action === 'delete') {
    output(await client.deleteSession(need(id, 'sessionId')));
  } else if (action === 'create') {
    const body = await readBody();
    if (
      typeof body.title !== 'string' ||
      !body.title.trim() ||
      (body.id !== undefined && typeof body.id !== 'string')
    ) {
      throw new CliArgumentError('创建会话需提供 title，可选字符串 id');
    }
    output(
      await client.createSession(body.title, body.id as string | undefined, {
        ...(body.approvalMode !== undefined ? { approvalMode: body.approvalMode as SessionApprovalMode | null } : {}),
      })
    );
  } else if (action === 'update') {
    output(
      await client.updateSession(
        need(id, 'sessionId'),
        await readBody<Parameters<HttpAgentClient['updateSession']>[1]>()
      )
    );
  } else {
    throw new CliArgumentError('未知 sessions 命令');
  }
}

async function handleRunCommand({ client, action, id, readBody, value, connection }: CommandContext) {
  if (action === 'start') {
    const body = await readBody<StartRunRequest>();
    body.modelKey = value('model-key') ?? body.modelKey;
    body.protocol = (value('protocol') ?? body.protocol) as StartRunRequest['protocol'];
    body.model = value('model') ?? body.model;
    if (!body.modelKey && !body.model) {
      throw new CliArgumentError('发起运行必须明确指定 modelKey 或 model');
    }
    output({ ...(await client.startRun(need(id, 'sessionId'), body)), status: 'accepted' });
  } else if (action === 'get') {
    output(await client.getRun(need(id, 'runId')));
  } else if (action === 'abort') {
    output(await client.abortRun(need(id, 'runId')));
  } else if (action === 'answer') {
    const body = await readBody<{ questionId: string; answer: QuestionAnswer }>();
    output(await client.answerQuestion(need(id, 'runId'), need(body.questionId, 'questionId'), body.answer));
  } else if (action === 'approve') {
    const decision = value('decision');
    if (!['approve_once', 'approve_session', 'deny'].includes(decision ?? '')) {
      throw new CliArgumentError('审批需指定有效 --decision');
    }
    output(
      await client.approveTool(
        need(id, 'runId'),
        need(value('tool-call'), '--tool-call'),
        decision as ApprovalAction,
        value('feedback')
      )
    );
  } else if (action === 'wait') {
    await waitForRun(need(id, 'runId'), integer(value('timeout-ms'), 30_000), connection);
  } else {
    throw new CliArgumentError('未知 runs 命令');
  }
}

async function readEventsOrTraces(group: string, { client, action, id, value, connection, types }: CommandContext) {
  const eventListQuery = () => ({
    after: integer(value('cursor'), 0),
    limit: integer(value('limit'), 200),
    runId: value('run'),
    types,
  });
  if (group === 'events') {
    if (action === 'list') {
      output(await client.queryEvents({ sessionId: id, ...eventListQuery() }));
    } else if (action === 'follow') {
      for await (const frame of client.streamSession(
        need(id, 'sessionId'),
        connection.signal,
        integer(value('cursor'), 0)
      )) {
        output(frame);
      }
    } else {
      throw new CliArgumentError('未知 events 命令');
    }
    return;
  }
  if (group === 'traces') {
    if (action === 'list') {
      output(await client.getTraces(need(id, 'sessionId'), eventListQuery()));
    } else if (action === 'jsonl') {
      output(await client.getJsonlTraces(need(id, 'sessionId'), integer(value('limit'), 150)));
    } else {
      throw new CliArgumentError('未知 traces 命令');
    }
    return;
  }
}

async function handleSkillCommand({ action, client, id, value, readBody }: CommandContext) {
  const skillAction = need(action, 'action');
  const skillId = skillAction === 'get' ? need(id?.trim() || undefined, 'skill 名称') : id;
  output(await client.skills(skillAction, skillId, value('body') ? await readBody() : undefined));
}

async function dispatchCommand(group: string, context: CommandContext) {
  const { action, client } = context;
  if (group === 'health' && !action) {
    output(await client.getHealth());
    return;
  }
  if (group === 'skills') {
    return handleSkillCommand(context);
  }
  if (group === 'models') {
    return handleModelCommand(context);
  }
  if (group === 'modes') {
    return handleModeCommand(context);
  }
  if (group === 'subagents' && action === 'list') {
    output(await client.listSubagents());
    return;
  }
  if (group === 'sessions') {
    return handleSessionCommand(context);
  }
  if (group === 'runs') {
    return handleRunCommand(context);
  }
  if (group === 'events' || group === 'traces') {
    return readEventsOrTraces(group, context);
  }
  throw new CliArgumentError(
    `未知命令；可用命令组：${CLI_COMMANDS.map((entry) => entry.group).join('、')}。运行 help 查看详情。`
  );
}

/** 除帮助文本外，stdout 仅写入 JSON 或 NDJSON，供脚本消费。 */
async function main(): Promise<void> {
  const parsed = parseCommand();
  const value = (name: string): string | undefined => parsed.values[name] as string | undefined;
  const [group, action, id] = parsed.positionals;
  // 命令清单只在 help.ts 维护，避免文档与分派逻辑各写一份。
  if (group === 'help' || !group) {
    process.stdout.write(`${renderCliHelp()}\n`);
    return;
  }
  if (parsed.positionals.length > 3) {
    throw new CliArgumentError('命令位置参数过多');
  }
  const server = serverAddress(value('server'));
  const controller = new AbortController();
  const apiToken = process.env.AGENT_API_TOKEN?.trim() || undefined;
  const client = new HttpAgentClient(server, controller.signal, { apiToken });
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await dispatchCommand(group, {
      client,
      action,
      id,
      value,
      readBody: <T>() => readCommandBody<T>(value('body'), controller.signal),
      connection: { server, apiToken, signal: controller.signal },
      types: parsed.values.type as string[] | undefined,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof AgentClientError ? { code: error.code, status: error.status } : {}),
    })}\n`
  );
  process.exitCode = error instanceof CliArgumentError ? 2 : 1;
});
