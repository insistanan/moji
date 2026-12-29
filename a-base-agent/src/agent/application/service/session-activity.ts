import type { ModelSelection, StreamingRunSnapshot } from '#agent/protocol/types.ts';
import type { AgentRuntime, RuntimeSteeringMessage } from '#agent/runtime/loop/agent-loop.ts';
import type { SubagentAccess, SubagentApproval } from '#agent/application/subagents/policy.ts';
import { AgentServiceError } from './service-error.ts';

type SessionOperation = { id: string; kind: 'run' | 'compact' | 'extension' };

/** 运行负载由生命周期和插话控制器更新；登记与释放只经过 SessionActivity。 */
export interface ActiveRun<TState> {
  sessionId: string;
  controller: AbortController;
  signal: AbortSignal;
  inheritedApproval?: SubagentApproval<TState>;
  inheritedAccess?: SubagentAccess<TState>;
  draft: StreamingRunSnapshot;
  steeringQueue: RuntimeSteeringMessage[];
  compacting?: boolean;
  rootRunId: string;
  completion?: ReturnType<AgentRuntime<TState>['run']>;
}

/** 会话操作、运行和收尾的唯一登记处，不把可变集合交给协作者。 */
export class SessionActivity<TState> {
  private readonly operations = new Map<string, SessionOperation>();
  private readonly runs = new Map<string, ActiveRun<TState>>();
  private readonly interrupting = new Set<string>();
  private readonly managedChildren = new Set<string>();
  private readonly models = new Map<string, ModelSelection>();
  private readonly completions = new Set<Promise<unknown>>();

  operation(sessionId: string): Readonly<SessionOperation> | undefined {
    return this.operations.get(sessionId);
  }

  run(runId: string): ActiveRun<TState> | undefined {
    return this.runs.get(runId);
  }

  get runCount(): number {
    return this.runs.size;
  }

  isBusy(sessionId: string): boolean {
    return this.operations.has(sessionId) || this.interrupting.has(sessionId);
  }

  get hasActivity(): boolean {
    return this.operations.size > 0 || this.interrupting.size > 0 || this.managedChildren.size > 0;
  }

  requireIdle(sessionId: string): void {
    if (this.isBusy(sessionId)) {
      throw new AgentServiceError('SESSION_BUSY', '当前会话正在运行、压缩或等待中止收尾', 409);
    }
  }

  acquire(sessionId: string, operation: SessionOperation): void {
    this.requireIdle(sessionId);
    this.operations.set(sessionId, operation);
  }

  /** 在首次读库前占位。运行一旦登记，释放责任就移交给运行的终态处理。 */
  async reserve<T>(sessionId: string, operation: SessionOperation, work: () => Promise<T>): Promise<T> {
    this.acquire(sessionId, operation);
    try {
      return await this.track(work());
    } finally {
      if (!this.runs.has(operation.id)) {
        this.release(sessionId, operation.id);
      }
    }
  }

  startRun(runId: string, run: ActiveRun<TState>): void {
    if (this.operations.get(run.sessionId)?.id !== runId) {
      throw new Error('Run does not own its session');
    }
    this.runs.set(runId, run);
  }

  /** 终态广播前调用；异常收尾可再次调用，但绝不释放后继操作。 */
  release(sessionId: string, operationId: string): void {
    if (this.operations.get(sessionId)?.id === operationId) {
      this.operations.delete(sessionId);
    }
    this.runs.delete(operationId);
  }

  beginInterrupt(sessionId: string): void {
    this.interrupting.add(sessionId);
  }

  endInterrupt(sessionId: string): void {
    this.interrupting.delete(sessionId);
  }

  isInterrupting(sessionId: string): boolean {
    return this.interrupting.has(sessionId);
  }

  activateChild(sessionId: string): void {
    this.managedChildren.add(sessionId);
  }

  deactivateChild(sessionId: string): void {
    this.managedChildren.delete(sessionId);
  }

  isManagedChild(sessionId: string): boolean {
    return this.managedChildren.has(sessionId);
  }

  rememberModel(sessionId: string, selection: ModelSelection): void {
    this.models.set(sessionId, selection);
  }

  lastModel(sessionId: string): ModelSelection | undefined {
    return this.models.get(sessionId);
  }

  forgetSession(sessionId: string): void {
    this.models.delete(sessionId);
  }

  track<T>(operation: Promise<T>): Promise<T> {
    const completion = operation.finally(() => this.completions.delete(completion));
    this.completions.add(completion);
    return completion;
  }

  pendingCompletions(): Promise<unknown>[] {
    return [...this.completions];
  }

  abortRuns(): void {
    for (const run of this.runs.values()) {
      run.controller.abort();
    }
  }
}
