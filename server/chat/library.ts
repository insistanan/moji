import { documentHandle } from '@shared/documents.ts';
import { randomUUID } from 'node:crypto';
import { raw, Router } from 'express';
import { z } from 'zod';
import { AgentServiceError } from '@agent/index.ts';
import type { Kernel } from '../agent.ts';
import type { MessageState } from './messageState.ts';
import { choice } from '@shared/requests.ts';
import { visualViewSchema } from '@shared/visual/resource.ts';
import { organize } from './writing.ts';

const source = z.object({ session: z.string().regex(/^[\w-]{1,128}$/), node: z.string().max(128).optional() });
const kind = z.enum(['asset', 'note']);
const identity = z.object({ id: z.uuid(), revision: z.number().int().positive() });
const paper = identity.partial().extend({
  kind,
  title: z.string().trim().max(180),
  body: z.string().trim().min(1, '请先填写正文。').max(200000),
  category: z.string().max(48),
  tags: z.string().trim().max(512),
  sources: z.array(source).max(200),
  original: z.object({ id: z.uuid(), name: z.string().max(255), document: documentHandle.optional() }).optional(),
  view: visualViewSchema.optional(),
  created: z.number().int().positive().optional(),
});
const writing = z.object({
  chat: choice,
  text: z.string().trim().min(1).max(240000),
  instruction: z.string().trim().max(3000),
});
function conflict(): never {
  throw new AgentServiceError('STALE_PAPER', '内容已更新或删除。请先另存副本，再重新打开。', 409);
}
export function library(kernel: Kernel, { db, documents }: MessageState) {
  const router = Router();
  db.exec(`CREATE TABLE IF NOT EXISTS papers (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    category TEXT NOT NULL, tags TEXT NOT NULL, sources TEXT NOT NULL,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, revision INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS paper_kind ON papers(kind,updated);
  CREATE TABLE IF NOT EXISTS paper_versions (
    id TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(id,revision)
  );`);
  db.exec('CREATE TABLE IF NOT EXISTS originals (id TEXT PRIMARY KEY, name TEXT NOT NULL, bytes BLOB NOT NULL)');
  if (
    !db
      .prepare('PRAGMA table_info(papers)')
      .all()
      .some((c) => c.name === 'original')
  )
    db.exec('ALTER TABLE papers ADD COLUMN original TEXT');
  if (
    !db
      .prepare('PRAGMA table_info(papers)')
      .all()
      .some((c) => c.name === 'view')
  )
    db.exec('ALTER TABLE papers ADD COLUMN view TEXT');
  router.post('/originals', raw({ type: 'application/octet-stream', limit: '10mb' }), (req, res) => {
    const name = z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\/\\\x00-\x1f]+$/)
      .parse(req.query.name);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new AgentServiceError('NO_FILE', '文件为空。', 400);
    const id = randomUUID();
    db.prepare('INSERT INTO originals VALUES (?,?,?)').run(id, name, req.body);
    res.json({ id, name });
  });
  router.get('/originals/:id', (req, res) => {
    const file = db.prepare('SELECT name,bytes FROM originals WHERE id=?').get(z.uuid().parse(req.params.id));
    if (!file || !(file.bytes instanceof Uint8Array)) return res.sendStatus(404);
    res
      .attachment(String(file.name))
      .type('application/octet-stream')
      .set('X-Content-Type-Options', 'nosniff')
      .send(Buffer.from(file.bytes));
  });
  const get = db.prepare('SELECT * FROM papers WHERE id=?');
  const unpack = (row: Record<string, unknown>) => ({
    ...row,
    original: row.original ? JSON.parse(String(row.original)) : undefined,
    sources: JSON.parse(String(row.sources)),
    view: row.view ? String(row.view) : undefined,
  });
  function transaction<T>(execute: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = execute();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const indexed = !!db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()?.enabled;
  if (indexed && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='paper_search'").get())
    transaction(() => {
      db.exec(`CREATE VIRTUAL TABLE paper_search USING fts5(title,tags,category,body,tokenize='trigram');
      INSERT INTO paper_search(rowid,title,tags,category,body) SELECT rowid,title,tags,category,body FROM papers;
      CREATE TRIGGER paper_added AFTER INSERT ON papers BEGIN
        INSERT INTO paper_search(rowid,title,tags,category,body) VALUES(new.rowid,new.title,new.tags,new.category,new.body); END;
      CREATE TRIGGER paper_removed AFTER DELETE ON papers BEGIN DELETE FROM paper_search WHERE rowid=old.rowid; END;
      CREATE TRIGGER paper_changed AFTER UPDATE ON papers BEGIN
        UPDATE paper_search SET title=new.title,tags=new.tags,category=new.category,body=new.body WHERE rowid=new.rowid; END;`);
    });
  router.get('/library/:kind', async (req, res) => {
    const term = z
      .string()
      .max(300)
      .parse(req.query.q ?? '');
    const offset = z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(req.query.offset ?? 0);
    const useIndex = indexed && Array.from(term).length >= 3;
    const fields =
      'SELECT p.id,p.kind,p.title,p.category,p.tags,p.created,p.updated,p.revision,p.sources,p.view,substr(p.body,1,135) AS body FROM papers p ';
    const category = kind.parse(req.params.kind);
    const attached =
      term && category === 'asset'
        ? db
            .prepare(`SELECT DISTINCT json_extract(original,'$.document.id') doc
      FROM papers WHERE kind='asset' AND json_extract(original,'$.document.id') IS NOT NULL`)
            .all()
            .map((r) => String(r.doc))
        : [];
    const matches = attached.length ? JSON.stringify(await documents.matching(attached, term)) : '[]';
    const inAttachment = "json_extract(p.original,'$.document.id') IN (SELECT value FROM json_each(?))";
    const sql = useIndex
      ? fields +
        `LEFT JOIN (SELECT rowid AS paper_id,rank FROM paper_search WHERE paper_search MATCH ?) hit
          ON hit.paper_id=p.rowid WHERE p.kind=? AND (hit.paper_id IS NOT NULL OR ${inAttachment})
          ORDER BY hit.rank IS NULL,hit.rank,p.updated DESC,p.id`
      : fields +
        `WHERE p.kind=? AND (instr(lower(title||char(10)||body||char(10)||tags||char(10)||category),lower(?))>0
        OR ${inAttachment}) ORDER BY (instr(lower(title),lower(?))>0) DESC, updated DESC,id`;
    const phrase = '"' + term.replaceAll('"', '""') + '"';
    const args = useIndex ? [phrase, category, matches] : [category, term, matches, term];
    const rows = db.prepare(sql + ' LIMIT 41 OFFSET ?').all(...args, offset);
    res.json({ items: rows.slice(0, 40).map(unpack), more: rows.length > 40, indexed });
  });
  router.get('/paper/:id', (req, res) => {
    const row = get.get(z.uuid().parse(req.params.id));
    if (!row) return conflict();
    res.json(unpack(row));
  });
  router.get('/versions/:id', (req, res) => {
    const key = z.uuid().parse(req.params.id);
    if (req.query.revision) {
      const row = db
        .prepare('SELECT snapshot FROM paper_versions WHERE id=? AND revision=?')
        .get(key, z.coerce.number().int().positive().parse(req.query.revision));
      if (!row) return conflict();
      return res.json(JSON.parse(String(row.snapshot)));
    }
    res.json(db.prepare('SELECT revision,updated FROM paper_versions WHERE id=? ORDER BY revision DESC').all(key));
  });
  router.post('/paper', (req, res) => {
    const input = paper.parse(req.body);
    const key = input.id ?? randomUUID();
    const now = Date.now();
    const title = input.title || input.body.split('\n')[0].slice(0, 50);
    const result = transaction(() => {
      if (input.original?.document) {
        const doc = documents.authorize(input.original.document);
        if (
          input.kind !== 'asset' ||
          doc.id !== input.original.id ||
          doc.name !== input.original.name ||
          doc.name !== input.original.document.name ||
          doc.count !== input.original.document.count
        )
          throw new AgentServiceError('FILE_INVALID', '附件不匹配。', 400);
      } else if (
        input.original &&
        !db.prepare('SELECT 1 FROM originals WHERE id=? AND name=?').get(input.original.id, input.original.name)
      )
        throw new AgentServiceError('FILE_MISSING', '原文件不可用，请重新导入。', 409);
      if (input.id) {
        const prior = get.get(key);
        if (!prior || prior.kind !== input.kind || prior.revision !== input.revision) return conflict();
        db.prepare('INSERT INTO paper_versions VALUES (?,?,?,?)').run(
          key,
          prior.revision,
          prior.updated,
          JSON.stringify(unpack(prior))
        );
        db.prepare(
          `UPDATE papers SET title=?,body=?,category=?,tags=?,sources=?,view=?,updated=?,revision=revision+1 WHERE id=?`
        ).run(
          title,
          input.body,
          input.category,
          input.tags,
          JSON.stringify(input.sources),
          input.view ?? null,
          now,
          key
        );
      } else {
        db.prepare(
          'INSERT INTO papers(id,kind,title,body,category,tags,sources,created,updated,revision,original,view) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)'
        ).run(
          key,
          input.kind,
          title,
          input.body,
          input.category,
          input.tags,
          JSON.stringify(input.sources),
          input.created ?? now,
          now,
          input.original ? JSON.stringify(input.original) : null,
          input.view ?? null
        );
      }
      return unpack(get.get(key)!);
    });
    res.json(result);
  });
  router.post('/paper/remove', (req, res) => {
    const input = identity.parse(req.body);
    transaction(() => {
      const original = get.get(input.id)?.original;
      if (!db.prepare('DELETE FROM papers WHERE id=? AND revision=?').run(input.id, input.revision).changes) conflict();
      db.prepare('DELETE FROM paper_versions WHERE id=?').run(input.id);
      if (typeof original === 'string') {
        const { id } = JSON.parse(original);
        db.prepare(`DELETE FROM originals WHERE id=? AND NOT EXISTS
          (SELECT 1 FROM papers WHERE json_extract(original,'$.id')=?)`).run(id, id);
      }
    });
    res.json({ ok: true });
  });
  router.post('/organize', async (req, res) => {
    const input = writing.parse(req.body);
    res.json({ body: await organize(kernel, res, input.chat, input.text, input.instruction) });
  });
  return router;
}
