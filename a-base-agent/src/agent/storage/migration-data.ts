import type {
  AgentEvent,
  ImportedSkillRecord,
  InternalMessage,
  RunRecord,
  SessionRecord,
} from '#agent/protocol/types.ts';
import type { DurablePendingApproval, ReferenceInboxItem, SessionRepository } from './session-repository.ts';
import { upgradeStoredEvent, upgradeStoredMessage, upgradeStoredSelection } from './protocol-upgrade.ts';

/** 迁移专用端口，不要求普通宿主仓储暴露底层执行日志。 */
export interface JournalEntry {
  runId: string;
  assistantId: string;
  callId: string;
  name: string;
  readOnly: boolean;
  status: string;
  startedAt: number;
  finishedAt: number | null;
}
export interface ArchivedEvent {
  cursor: number;
  eventId: string;
  sessionId: string;
  runId: string | null;
  seq: number | null;
  timestamp: number;
  payload: AgentEvent;
}
export interface SessionArchive<S> {
  session: SessionRecord<S>;
  branchVersion: number;
  messages: InternalMessage[];
  runs: RunRecord[];
  runBranchVersions: Record<string, number>;
  approvals: DurablePendingApproval[];
  references: ReferenceInboxItem[];
  executions: JournalEntry[];
  events: ArchivedEvent[];
}
export interface MigrationSeed {
  source: string;
  highWater: number;
  floor: number;
  skills: ImportedSkillRecord[];
  orphanEvents: ArchivedEvent[];
}
export interface MigrationStorage<S> extends Required<SessionRepository<S>> {
  migrationSource(): Promise<{ source: string; orphanEvents: ArchivedEvent[] }>;
  initializeMigration(seed: MigrationSeed): Promise<string[]>;
  exportSession(id: string): Promise<SessionArchive<S>>;
  importSession(data: SessionArchive<S>): Promise<void>;
}

/** 不依赖 createdAt 或数据库返回次序；显式拒绝孤儿、跨会话父节点和环。 */
function orderMessages<S>({ session, messages }: SessionArchive<S>) {
  const children = new Map<string, InternalMessage[]>();
  const ordered: InternalMessage[] = [];
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.sessionId !== session.id || ids.has(message.id)) {
      throw new Error('Invalid migration message: ' + message.id);
    }
    ids.add(message.id);
    upgradeStoredMessage(message);
    if (message.parentId === null) {
      ordered.push(message);
    } else {
      const siblings = children.get(message.parentId) ?? [];
      siblings.push(message);
      children.set(message.parentId, siblings);
    }
  }
  for (const parent of ordered) {
    for (const child of children.get(parent.id) ?? []) {
      ordered.push(child);
    }
  }
  if (ordered.length !== messages.length || (session.activeLeafId !== null && !ids.has(session.activeLeafId))) {
    throw new Error('Invalid migration tree: ' + session.id);
  }
  return ordered;
}

function validateRunVersions<S>(archive: SessionArchive<S>) {
  const { runs, session } = archive;
  if (runs.some((r) => r.status === 'running')) {
    throw new Error('Cannot migrate active run: ' + session.id);
  }
  if (!Number.isSafeInteger(archive.branchVersion) || archive.branchVersion < 0) {
    throw new Error('Invalid migration session branch version: ' + session.id);
  }
  for (const run of runs) {
    const version = archive.runBranchVersions[run.id];
    if (!Number.isSafeInteger(version) || version < 0 || version > archive.branchVersion) {
      throw new Error('Invalid migration run branch version: ' + run.id);
    }
  }
}

export function prepareArchive<S>(archive: SessionArchive<S>) {
  const ordered = orderMessages(archive);
  validateRunVersions(archive);
  const { session, runs, approvals, references, events } = archive;
  for (const rows of [runs, approvals, references, events]) {
    for (const row of rows) {
      if (row.sessionId !== session.id) {
        throw new Error('Mixed migration sessions');
      }
    }
  }
  for (const { resumeContext } of approvals) {
    upgradeStoredSelection(resumeContext.modelSelection);
    if (resumeContext.fallbackModel) {
      upgradeStoredSelection(resumeContext.fallbackModel);
    }
  }
  for (const e of events) {
    upgradeStoredEvent(e.payload);
  }
  return { ...archive, messages: ordered };
}

export function verifyArchive<S>(archive: SessionArchive<S>, count: number, leaf: string | null) {
  if (count !== archive.messages.length || leaf !== archive.session.activeLeafId) {
    throw new Error('Migration verification failed: ' + archive.session.id);
  }
}
