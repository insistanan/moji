import type { Response } from 'express';
import type { Conversation } from '@shared/chat/messages.ts';
import type { HistoryEvent } from '@shared/chat/events.ts';
import type { Service } from '../agent.ts';
import { openEvents } from '../http/events.ts';

async function restoreRuns(service: Service, entries: Map<string, Conversation>) {
  let after = 0;
  for (;;) {
    const page = await service.queryEvents({ after, types: ['run_started', 'run_finished'] });
    for (const event of page.events) {
      const item = entries.get(event.sessionId);
      if (!item) continue;
      if (event.type === 'run_started') {
        item.sentAt = event.timestamp;
        item.runId = event.runId;
      } else if (event.type === 'run_finished' && item.runId === event.runId) {
        delete item.runId;
      }
    }
    if (!page.hasMore) break;
    after = page.nextCursor;
  }
  for (const item of entries.values()) {
    if (!item.runId) continue;
    const state = await service.getRunState(item.runId);
    if (state.pendingApproval) item.status = 'waiting';
    else if (state.run.status === 'running' || state.run.status === 'queued') item.status = 'running';
    else delete item.runId;
  }
}

// 启动时只回放运行边界，不读取消息正文；后续按会话推送状态变化。
export async function createConversations(service: Service) {
  const entries = new Map<string, Conversation>();
  const clients = new Set<(event: HistoryEvent) => void>();
  const leaves = new Map<string, string | null>();
  function add({
    id,
    title,
    createdAt,
    activeLeafId,
  }: {
    id: string;
    title: string | null;
    createdAt: number;
    activeLeafId: string | null;
  }) {
    leaves.set(id, activeLeafId);
    entries.set(id, { id, title, sentAt: createdAt, status: 'idle', forked: id.startsWith('fork-') });
  }
  for (const session of await service.listSessions()) add(session);
  await restoreRuns(service, entries);

  const visible = (item: Conversation) => (leaves.get(item.id) === null ? { ...item, title: '新对话' } : item);
  const list = () => [...entries.values()].map(visible).sort((a, b) => b.sentAt - a.sentAt);
  service.events.onAny((event) => {
    const id = event.sessionId;
    if (event.type === 'session_created') add(event.session);
    const item = entries.get(id);
    if (!item) return;
    switch (event.type) {
      case 'session_created':
        break;
      case 'session_updated':
        if (item.title === event.session.title) return;
        item.title = event.session.title;
        break;
      case 'session_deleted':
        entries.delete(id);
        leaves.delete(id);
        break;
      case 'branch_switched':
      case 'message_committed': {
        const previous = leaves.get(id);
        const leaf = event.type === 'branch_switched' ? event.leafMessageId : event.message.id;
        leaves.set(id, leaf);
        if (previous !== null && leaf !== null) return;
        break;
      }
      case 'run_started':
        item.sentAt = event.timestamp;
        item.runId = event.runId;
        item.status = 'running';
        break;
      case 'tool_approval_requested':
      case 'tool_approval_resolved':
        if (event.runId !== item.runId) return;
        item.status = event.type === 'tool_approval_requested' ? 'waiting' : 'running';
        break;
      case 'run_finished':
        if (event.runId !== item.runId) return;
        item.status = 'idle';
        delete item.runId;
        break;
      default:
        return;
    }
    const change: HistoryEvent = event.type === 'session_deleted' ? { removed: id } : { item: visible(item) };
    for (const write of clients) write(change);
  });

  function subscribe(res: Response) {
    const write = openEvents<HistoryEvent>(res);
    write({ items: list() });
    clients.add(write);
    res.once('close', () => clients.delete(write));
  }
  return { list, subscribe, leaf: (id: string) => leaves.get(id) };
}
export type Conversations = Awaited<ReturnType<typeof createConversations>>;
