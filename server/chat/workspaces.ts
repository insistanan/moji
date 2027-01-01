import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { Router, json } from 'express';
import { z } from 'zod';
import type { InternalMessage } from '@agent/host.ts';
import { AgentServiceError } from '@agent/errors.ts';
import { documentHandle, entryPath, type DocumentHandle } from '@shared/documents.ts';
import type { Service } from '../agent.ts';
import { objectPath } from './archive.ts';

const client = z.uuid();
const auth = z.object({ id: z.uuid(), ticket: z.uuid() });
const commitId = z.string().regex(/^[0-9a-f]{40}$/);
const reply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('error'), message: z.string().max(500) }),
  z.object({ kind: z.literal('file'), doc: documentHandle }),
  z.object({
    kind: z.literal('list'),
    files: z.array(z.union([z.object({ directory: entryPath }), z.object({ path: entryPath })])).max(30),
    next: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal('search'),
    hits: z.array(z.object({ path: entryPath, line: z.number().int().positive(), excerpt: z.string().max(500) })).max(10),
    incomplete: z.boolean(),
    next: z.number().int().nonnegative().optional(),
  }),
]);
type Result = z.infer<typeof reply>;
type Action = { path?: string; filename?: string; query?: string; offset?: number; view?: string; latest?: boolean };
type Task = { key: string; id: string; run: string; action: Action; sent: boolean; finish: (value: Result) => void };
type Channel = { jobs: Map<string, Task>; wake?: () => void; touched: number };

// Forked messages may receive new run IDs. Only versions actually returned on this branch are inherited.
function history(messages: readonly InternalMessage[], workspace: string, visit?: (path: string, version: string) => void) {
  const refs = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'tool_result' || block.toolName !== 'read' || block.isError) continue;
      const raw = block.content.map((part) => part.type === 'text' ? part.text : '').join('');
      let data;
      try { data = JSON.parse(raw); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue; // A truncated result cannot establish ownership.
      }
      if (!Array.isArray(data?.results)) continue;
      for (const row of data.results) {
        if (row?.id !== workspace || row.pending || typeof row.path !== 'string' || typeof row.version !== 'string') continue;
        refs.set(row.path, row.version);
        visit?.(row.path, row.version);
      }
    }
  }
  return refs;
}

export function createWorkspaces(db: DatabaseSync, authorize: (doc: { id: string; ticket: string }) => DocumentHandle,
  original: (id: string) => Promise<unknown>) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_versions (
    workspace TEXT NOT NULL, run TEXT NOT NULL, path TEXT NOT NULL, doc TEXT NOT NULL,
    PRIMARY KEY(workspace,run,path));
    CREATE INDEX IF NOT EXISTS workspace_children ON workspace_versions(doc);
    CREATE TABLE IF NOT EXISTS workspace_settings(id TEXT PRIMARY KEY, commit_id TEXT, owner TEXT);`);
  const router = Router();
  const body = json({ limit: '128kb' });
  const channels = new Map<string, Channel>();
  const mounts = new Map<string, { channel: Channel; session?: string }>();
  const pinned = db.prepare('SELECT doc FROM workspace_versions WHERE workspace=? AND run=? AND path=?');
  const recorded = db.prepare('SELECT 1 FROM workspace_versions WHERE workspace=? AND path=? AND doc=?');
  const settings = db.prepare('SELECT commit_id,owner FROM workspace_settings WHERE id=?');
  const cached = new Map<string, Map<string, string>>();
  let service: Service;
  function connect(value: Service) { service = value; }
  function disconnect(id: string) {
    const mount = mounts.get(id);
    if (!mount) return;
    mounts.delete(id);
    for (const task of mount.channel.jobs.values()) {
      if (task.id === id) task.finish({ kind: 'error', message: '文件夹已断开，请重新关联。' });
    }
    mount.channel.wake?.();
  }
  function expire() {
    for (const [key, channel] of channels) {
      if (channel.touched > Date.now() - 90000) continue;
      for (const [id, mount] of mounts) if (mount.channel === channel) disconnect(id);
      channels.delete(key);
    }
    db.exec('DELETE FROM workspace_settings WHERE NOT EXISTS (SELECT 1 FROM documents WHERE documents.id=workspace_settings.id)');
  }
  function config(id: string) {
    const row = settings.get(id);
    return { commit: row?.commit_id ? String(row.commit_id) : undefined, owner: row?.owner ? String(row.owner) : undefined };
  }
  router.post('/workspaces/open', body, async (req, res) => {
    const { name, token, commit, reconnect, session } = z.object({
      name: entryPath.refine((s) => !s.includes('/')), token: client, commit: commitId.optional(),
      reconnect: auth.optional(), session: z.string().min(1).max(128).optional(),
    }).parse(req.body);
    expire();
    let doc: DocumentHandle;
    if (reconnect) {
      doc = authorize(reconnect);
      const saved = config(doc.id);
      if (doc.count !== 0 || name !== doc.name || saved.commit !== commit || !session ||
        (saved.owner && session !== saved.owner) || !db.prepare('SELECT 1 FROM document_owners WHERE session=? AND doc=?').get(session, doc.id))
        throw new AgentServiceError('DENIED', '请在原对话中重新授权，其他对话请单独添加文件夹。', 403);
      const state = await service.getSessionState(session);
      if (state.activeRunId) throw new AgentServiceError('BUSY', '请等本次回复结束后再重新授权。', 409);
      disconnect(doc.id);
    } else {
      doc = { id: randomUUID(), name, count: 0, ticket: randomUUID() };
      db.prepare("INSERT INTO documents(id,ticket,name,count,warnings,original,touched) VALUES(?,?,?,0,'[]',X'',?)")
        .run(doc.id, doc.ticket, name, Date.now());
    }
    const channel: Channel = channels.get(token) ?? { jobs: new Map(), touched: Date.now() };
    channel.touched = Date.now();
    channels.set(token, channel);
    mounts.set(doc.id, { channel, session: reconnect ? session : undefined });
    db.prepare('INSERT OR REPLACE INTO workspace_settings VALUES(?,?,?)').run(doc.id, commit ?? null, reconnect ? session! : null);
    res.json(doc);
  });
  router.post('/workspaces/close', body, (req, res) => {
    const { id, token } = z.object({ id: z.uuid(), token: client }).parse(req.body);
    if (mounts.get(id)?.channel === channels.get(token)) disconnect(id);
    res.json({ ok: true });
  });
  router.post('/workspaces/next', body, async (req, res) => {
    const { token, ids, busy } = z.object({ token: client, ids: z.array(z.uuid()), busy: z.array(z.uuid()) }).parse(req.body);
    const channel = channels.get(token);
    if (!channel) throw new AgentServiceError('OFFLINE', '工作区已断开，请重新关联。', 410);
    channel.touched = Date.now();
    const next = () => {
      const closed = ids.filter((id) => mounts.get(id)?.channel !== channel);
      if (closed.length) return { closed };
      const task = [...channel.jobs.values()].find((job) => !job.sent && !busy.includes(job.id));
      if (task) return { key: task.key, id: task.id, run: task.run, action: task.action };
    };
    if (!next()) await new Promise<void>((resolve) => {
      function wake() {
        clearTimeout(timer);
        res.off('close', wake);
        if (channel!.wake === wake) channel!.wake = undefined;
        resolve();
      }
      const timer = setTimeout(wake, busy.length ? 2000 : 20000);
      channel.wake?.();
      channel.wake = wake;
      res.once('close', wake);
    });
    if (res.destroyed) return;
    const job = next();
    if (job?.key) channel.jobs.get(job.key)!.sent = true;
    res.json(job ?? null);
  });
  router.post('/workspaces/reply', body, (req, res) => {
    const { token, key, result } = z.object({ token: client, key: z.uuid(), result: reply }).parse(req.body);
    const channel = channels.get(token);
    const task = channel?.jobs.get(key);
    if (task?.sent) task.finish(result);
    res.json({ ok: !!task });
    channel?.wake?.();
  });
  router.post('/workspaces/version', body, async (req, res) => {
    const input = auth.extend({ session: z.string().min(1).max(128), version: z.uuid(), path: entryPath }).parse(req.body);
    authorize(input);
    const { activeBranch } = await service.getSessionState(input.session);
    const visible = new Set<string>();
    history(activeBranch, input.id, (path, version) => {
      if (path === input.path) visible.add(version);
    });
    if (!visible.has(input.version) || !recorded.get(input.id, input.path, input.version))
      throw new AgentServiceError('MISSING_VERSION', '当前分支中没有这次引用。', 404);
    const lookup = db.prepare('SELECT id,ticket,name,count FROM documents WHERE id=?');
    const versions = [...visible].filter((id) => recorded.get(input.id, input.path, id))
      .map((id) => documentHandle.parse(lookup.get(id)));
    const { owner, commit } = config(input.id);
    res.json({ versions, commit, local: owner === input.session });
  });
  router.post('/workspaces/info', body, async (req, res) => {
    const input = auth.extend({ session: z.string().optional() }).parse(req.body);
    const { id } = authorize(input);
    const { commit, owner } = config(id);
    const rows = db.prepare('SELECT DISTINCT doc FROM workspace_versions WHERE workspace=?').all(id);
    const sizes = new Map<string, number>();
    for (const row of rows) {
      const hash = await original(String(row.doc));
      if (typeof hash !== 'string') throw new Error('未找到引用原件。');
      if (!sizes.has(hash)) sizes.set(hash, (await stat(objectPath(hash))).size);
    }
    res.json({ commit, canReconnect: !!input.session && (!owner || owner === input.session),
      count: rows.length, unique: sizes.size, bytes: [...sizes.values()].reduce((n, size) => n + size, 0) });
  });
  function bind(id: string, session: string) {
    const mount = mounts.get(id);
    if (!mount || mount.session) return;
    mount.session = session;
    db.prepare('UPDATE workspace_settings SET owner=? WHERE id=?').run(session, id);
  }
  function release(session: string) {
    for (const [id, mount] of mounts) if (mount.session === session) disconnect(id);
  }
  async function previous(id: string, session: string, run: string, path: string) {
    const key = JSON.stringify([session, run, id]);
    let refs = cached.get(key);
    if (!refs) {
      const state = await service.getSessionState(session);
      if (state.activeRunId !== run) throw new Error('当前回复已结束。');
      refs = history(state.activeBranch, id);
      if (cached.size >= 64) cached.delete(cached.keys().next().value!);
      cached.set(key, refs);
    }
    const doc = refs.get(path);
    return doc && recorded.get(id, path, doc) ? doc : undefined;
  }
  async function read(id: string, session: string, run: string, action: Action, signal: AbortSignal) {
    const { path, query, filename, view, offset } = action;
    const file = !!path && !query && !filename && view !== 'list';
    if (file) {
      const existing = pinned.get(id, run, path);
      if (existing) return { kind: 'version' as const, version: String(existing.doc) };
      if (!action.latest) {
        const prior = await previous(id, session, run, path);
        if (prior) return { kind: 'version' as const, version: prior, historical: true };
      }
    }
    const mount = mounts.get(id);
    if (!mount || mount.session !== session || mount.channel.touched < Date.now() - 90000)
      throw new Error('当前对话未连接此工作区。请重新关联文件夹，历史引用仍可查看。');
    const { channel } = mount;
    if (channel.jobs.size >= 12) throw new Error('文件读取繁忙，请稍后再试。');
    signal.throwIfAborted();
    const key = randomUUID();
    const result = await new Promise<Result>((resolve) => {
      function cancel() { finish({ kind: 'error', message: '读取已取消或超时，请确认授权页面仍打开。' }); }
      function finish(value: Result) {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        channel.jobs.delete(key);
        resolve(value);
      }
      const timer = setTimeout(cancel, 60000);
      signal.addEventListener('abort', cancel, { once: true });
      channel.jobs.set(key, { key, id, run, action: { path, query, filename, view, offset }, sent: false, finish });
      channel.wake?.();
    });
    signal.throwIfAborted();
    if (result.kind === 'error') throw new Error(result.message);
    if (result.kind !== 'file') return result;
    const doc = authorize(result.doc);
    if (!file || !path || doc.count !== 1 || doc.name !== path.split('/').at(-1)) throw new Error('返回的文件与请求不符。');
    db.prepare('INSERT OR IGNORE INTO workspace_versions VALUES(?,?,?,?)').run(id, run, path, doc.id);
    return { kind: 'version' as const, version: String(pinned.get(id, run, path)!.doc) };
  }
  return { router, bind, release, read, expire, connect, config };
}
