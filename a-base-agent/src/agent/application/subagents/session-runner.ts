import { randomUUID } from 'node:crypto';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import type { ModelSelection, SessionRecord, StartRunRequest } from '#agent/protocol/types.ts';
import type { AgentRuntime } from '#agent/runtime/loop/agent-loop.ts';
import type { SubagentSessionRepository } from '#agent/storage/session-repository.ts';
import type { SubagentPolicy } from './policy.ts';

interface SubagentSessionDependencies<TState> {
  repo: SubagentSessionRepository<TState>;
  createInitialState: () => TState;
  resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
  policy: SubagentPolicy<TState>;
  selection: ModelSelection;
  activate: (sessionId: string) => void;
  deactivate: (sessionId: string) => void;
  created: (session: SessionRecord<TState>) => Promise<void>;
  launch: (
    sessionId: string,
    request: StartRunRequest,
    target: ResolvedModelTarget
  ) => Promise<{
    runId: string;
    completion: ReturnType<AgentRuntime<TState>['run']>;
  }>;
}

/** 子会话建立、最终报告提取与释放；父运行的权限和锁归属由服务检查。 */
export async function runSubagentSession<TState>(
  parent: { sessionId: string; rootSessionId: string; depth: number },
  task: { title: string; instruction: string },
  signal: AbortSignal,
  onCreated: (sessionId: string) => void,
  deps: SubagentSessionDependencies<TState>
): Promise<{ sessionId: string; text: string }> {
  signal.throwIfAborted();
  const target = deps.resolveModel(deps.selection);
  const sessionId = `session-${randomUUID()}`;
  const session = await deps.repo.createSubagentSession(sessionId, deps.createInitialState(), task.title, {
    parentSessionId: parent.sessionId,
    rootSessionId: parent.rootSessionId,
    depth: parent.depth,
    role: 'subagent',
    modeId: deps.policy.modeId,
  });
  deps.activate(sessionId);
  try {
    await deps.created(session);
    onCreated(sessionId);
    const { runId, completion } = await deps.launch(sessionId, { ...deps.selection, input: task.instruction }, target);
    const result = await completion;
    signal.throwIfAborted();
    if (result.status !== 'completed') {
      const run = (await deps.repo.getRuns(sessionId)).find((item) => item.id === runId);
      throw new Error(run?.error?.message ?? `Subagent run ${result.status}`);
    }
    const output = (await deps.repo.getActiveBranchMessages(sessionId)).at(-1);
    if (output?.role !== 'assistant' || output.runId !== runId) {
      throw new Error('Subagent returned no final message');
    }
    const text = output.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim();
    if (!text) {
      throw new Error('Subagent returned no final text');
    }
    return { sessionId, text };
  } finally {
    deps.deactivate(sessionId);
  }
}
