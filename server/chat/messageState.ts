import { createDocuments } from './documents.ts';
import { DatabaseSync } from 'node:sqlite';
import type { InternalMessage } from '@agent/host.ts';
import type { Recovery } from '@shared/chat/events.ts';
import type { ToolAccess } from '@shared/chat/tools.ts';

export function createMessageState() {
  const db = new DatabaseSync('data/message-state.db');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_access (session TEXT PRIMARY KEY, search INTEGER, image INTEGER);
    CREATE TABLE IF NOT EXISTS rewinds (
      session TEXT PRIMARY KEY, token TEXT NOT NULL, previous TEXT NOT NULL,
      target TEXT, source TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
  const documents = createDocuments(db);
  let cleanup: NodeJS.Timeout | undefined;
  // 未单独设置的工具跟随默认值。旧版逐条消息的工具意图不代表授权。
  const getAccess = db.prepare('SELECT search, image FROM tool_access WHERE session = ?');
  const setAccess = db.prepare(`INSERT INTO tool_access (session, search, image) VALUES (?, ?, ?)
    ON CONFLICT(session) DO UPDATE SET search = COALESCE(excluded.search, search), image = COALESCE(excluded.image, image)`);
  const listeners = new Set<(id: string) => void>();
  function access(id: string): ToolAccess {
    const row = getAccess.get(id);
    const result: ToolAccess = {};
    if (row?.search != null) result.search = row.search === 1;
    if (row?.image != null) result.image = row.image === 1;
    return result;
  }
  function grant(id: string, patch: ToolAccess) {
    setAccess.run(
      id,
      patch.search === undefined ? null : Number(patch.search),
      patch.image === undefined ? null : Number(patch.image)
    );
    for (const notify of listeners) notify(id);
  }
  const save = db.prepare(
    'INSERT OR REPLACE INTO rewinds (session, token, previous, target, source, expires) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const lookup = db.prepare('SELECT * FROM rewinds WHERE session = ? AND target IS ?');
  const remove = db.prepare('DELETE FROM rewinds WHERE session = ? AND token = ?');
  function recovery(id: string, leaf: string | null): Recovery | undefined {
    const row = lookup.get(id, leaf);
    if (row) return { token: String(row.token), expiresAt: Number(row.expires) };
  }
  return {
    db,
    documents,
    startCleanup() {
      const clean = () => void documents.sweep().catch((error) => console.error('临时附件清理失败', error));
      clean();
      cleanup = setInterval(clean, 3600000).unref();
    },
    access,
    grant,
    recovery,
    onAccessChange(notify: (id: string) => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    prepare(id: string, token: string, leaf: string, message: InternalMessage, target: string | null) {
      const prior = lookup.get(id, leaf);
      save.run(id, token, leaf, target, message.runId ?? message.id, Date.now() + 30_000);
      return () => {
        if (prior) save.run(id, prior.token, prior.previous, prior.target, prior.source, prior.expires);
        else remove.run(id, token);
      };
    },
    undoTarget(id: string, token: string, leaf: string | null) {
      const row = lookup.get(id, leaf);
      if (row && row.token === token && Number(row.expires) > Date.now()) return String(row.previous);
    },
    forget(id: string, token: string) {
      remove.run(id, token);
    },
    close() {
      clearInterval(cleanup);
      void documents.close();
      db.close();
    },
  };
}
export type MessageState = ReturnType<typeof createMessageState>;
