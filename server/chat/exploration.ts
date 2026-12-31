import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { AgentServiceError } from '@agent/index.ts';
import { buildPathToMessage } from '@agent/runtime/context/branch-navigation.ts';
import type { PageEvent } from '@shared/contracts.ts';
import { sendRequest } from '@shared/requests.ts';
import type { Service } from '../agent.ts';
import { selectedChat } from '../config.ts';
import { openEvents } from '../http/events.ts';
import type { createChatActions } from './actions.ts';
import type { MessageState } from './messageState.ts';
import { stream } from './stream.ts';

const id = z.string().regex(/^[\w-]{1,128}$/);
const title = z.string().trim().min(1).max(80);
const fork = z.object({ id: z.uuid(), parent: id, node: id, title, first: sendRequest.optional() });
const subscription = z.object({
  connection: z.uuid(),
  version: z.number().int().positive(),
  ids: z.array(z.object({ id, epoch: z.uuid() })),
});
type Targets = z.infer<typeof subscription>['ids'];

export function exploration(
  service: Service,
  messages: MessageState,
  actions: ReturnType<typeof createChatActions>,
  exports?: {
    cardForTool: (sessionId: string, runId: string, toolCallId: string) => import('@shared/export/protocol.ts').ExportCard | undefined;
    onSessionChange: (sessionId: string, refresh: () => void) => () => void;
  }
) {
  const router = Router();
  const { db } = messages;
  db.exec(`CREATE TABLE IF NOT EXISTS forks (
    session TEXT PRIMARY KEY, parent TEXT NOT NULL, node TEXT NOT NULL, boundary TEXT NOT NULL
  )`);
  if (
    !db
      .prepare('PRAGMA table_info(forks)')
      .all()
      .some((c) => c.name === 'requested')
  )
    db.exec('ALTER TABLE forks ADD COLUMN requested TEXT');
  const starting = new Set<string>();
  router.get('/branches', (_req, res) => {
    res.json(db.prepare('SELECT session,parent,node,boundary FROM forks').all());
  });
  router.post('/branches', async (req, res) => {
    const input = fork.parse(req.body);
    const session = `fork-${input.id}`;
    if (starting.has(session)) throw new AgentServiceError('STARTING', '分支正在创建，请稍后确认。', 409);
    const existing = db.prepare('SELECT * FROM forks WHERE session=?').get(session);
    if (existing) {
      if (existing.parent !== input.parent || (existing.requested ?? existing.node) !== input.node)
        throw new AgentServiceError('FORK_CONFLICT', '分支来源不一致，请重新打开。', 409);
      // 重试只返回已创建的分支，不重放首条消息。
      return res.json({ ...existing, recovered: true });
    }
    if (input.first) selectedChat(input.first.chat);
    starting.add(session);
    try {
      const history = await service.getSessionHistory(input.parent);
      const path = buildPathToMessage(history.allMessages, input.node);
      if (!path || path.at(-1)?.reference) throw new AgentServiceError('NO_SOURCE', '找不到原来的分叉位置。', 409);
      const result = await service.forkSession(input.parent, {
        id: session,
        title: input.title,
        kind: 'standalone',
        leafMessageId: input.node,
      });
      const boundary = result.session.activeLeafId;
      const node = path[result.forkedMessageCount - 1]?.id;
      try {
        if (!node || !boundary) throw new AgentServiceError('EMPTY_FORK', '还没有可继承的对话内容。', 409);
        db.prepare('INSERT INTO forks(session,parent,node,boundary,requested) VALUES (?,?,?,?,?)').run(
          session,
          input.parent,
          node,
          boundary,
          input.node
        );
        messages.documents.remember(session, (await service.getSessionState(session)).activeBranch);
        if (input.first) {
          for (const tool of ['image', 'search'] as const) {
            const enabled = input.first.access?.[tool];
            if (enabled !== undefined) actions.setAccess(session, tool, enabled);
          }
          await actions.send({ ...input.first, id: session, leafId: boundary });
        }
      } catch (error) {
        // 只清理尚未启动、没有新增内容的副本，绝不因响应断开删除已开始的对话。
        const state = await service.getSessionState(session);
        if (
          !state.activeOperation &&
          state.session.activeLeafId === boundary &&
          !(await service.getSessionHistory(session)).runs.length
        )
          await service.deleteSession(session);
        throw error;
      }
      res.json({ session, parent: input.parent, node, boundary });
    } finally {
      starting.delete(session);
    }
  });
  router.post('/rename', async (req, res) => {
    const input = z.object({ id, title }).parse(req.body);
    await service.updateSession(input.id, { title: input.title });
    res.json({ ok: true });
  });

  const connections = new Map<string, (ids: Targets, version: number) => void>();
  router.get('/pages', (req, res) => {
    const initial = req.query.ids ? z.array(id).parse(String(req.query.ids).split(',')) : [];
    const connection = randomUUID();
    const emit = openEvents<{ id: string; event: PageEvent; epoch: string } | { connection: string }>(res);
    const live = new Map<string, { epoch: string; stop: () => void }>();
    let applied = -1;
    function update(ids: Targets, version: number) {
      if (version <= applied) return;
      applied = version;
      const wanted = new Map(ids.map((item) => [item.id, item.epoch]));
      for (const [key, { stop, epoch }] of live) {
        if (wanted.get(key) === epoch) continue;
        stop();
        live.delete(key);
      }
      res.setMaxListeners(wanted.size + 8);
      for (const [key, epoch] of wanted) {
        if (!live.has(key))
          live.set(key, {
            epoch,
            stop: stream(
              service,
              messages,
              key,
              res,
              (event) => emit({ id: key, event, epoch }),
              exports?.cardForTool,
              exports?.onSessionChange
            ),
          });
      }
    }
    connections.set(connection, update);
    res.once('close', () => connections.delete(connection));
    if (!initial.length) emit({ connection });
    update(
      initial.map((id) => ({ id, epoch: randomUUID() })),
      0
    );
  });
  router.post('/pages', (req, res) => {
    const { connection, ids, version } = subscription.parse(req.body);
    const update = connections.get(connection);
    if (!update) throw new AgentServiceError('DISCONNECTED', '对话连接已断开，请重连。', 409);
    update(ids, version);
    res.json({ ok: true });
  });
  service.events.on('session_deleted', ({ sessionId }) => {
    db.prepare('DELETE FROM forks WHERE session=? OR parent=?').run(sessionId, sessionId);
    db.prepare('DELETE FROM tool_access WHERE session=?').run(sessionId);
  });
  return router;
}
