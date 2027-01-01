import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  existsSync,
  openSync,
  readSync,
  closeSync,
  writeFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldThread } from 'node:timers/promises';
import {
  documentRef,
  archive,
  documentsAccept,
  raster,
  validPath,
  MB,
  type Limits,
  type UploadPlan,
} from '@shared/documents.ts';
import { root, stage, objects, previews, objectPath, originals, unpack, type Budget, type Member } from './archive.ts';
import { bookmarks, markup, office, openPdf, pdfText, textStream } from './formats.ts';
import { readerQueries } from './readerQueries.ts';

const port = parentPort!;
const limits: Limits = workerData;
const db = new DatabaseSync(join(root, 'index.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS packages(id TEXT PRIMARY KEY,original TEXT,remaining INTEGER,warnings TEXT);
CREATE TABLE IF NOT EXISTS files(doc TEXT,path TEXT,hash TEXT,size INTEGER,depth INTEGER,state TEXT DEFAULT 'queued',pages INTEGER DEFAULT 1,outline TEXT,problem TEXT,PRIMARY KEY(doc,path));
CREATE INDEX IF NOT EXISTS queue ON files(state);
CREATE INDEX IF NOT EXISTS package_queue ON files(doc,state);
CREATE TABLE IF NOT EXISTS directory(doc TEXT,parent TEXT,path TEXT,folder INTEGER,PRIMARY KEY(doc,parent,path));
CREATE TABLE IF NOT EXISTS pages(doc TEXT,path TEXT,page INTEGER,label TEXT,images TEXT,dimension TEXT,heading TEXT,PRIMARY KEY(doc,path,page));
CREATE TABLE IF NOT EXISTS blocks(doc TEXT,path TEXT,page INTEGER,raw INTEGER,pos INTEGER,line INTEGER,last INTEGER,body TEXT,tail TEXT,pairs TEXT,PRIMARY KEY(doc,path,page,raw,pos));
CREATE INDEX IF NOT EXISTS lines ON blocks(doc,path,page,raw,last);
CREATE TABLE IF NOT EXISTS resources(doc TEXT,hash TEXT,PRIMARY KEY(doc,hash));
CREATE INDEX IF NOT EXISTS resource_hash ON resources(hash);`);
const indexed = !!db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()?.enabled;
if (indexed && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='terms'").get())
  db.exec(`BEGIN;
CREATE VIRTUAL TABLE terms USING fts5(body,tail,pairs,content='blocks',content_rowid='rowid',tokenize='trigram');
INSERT INTO terms(terms) VALUES('rebuild');
CREATE TRIGGER add_term AFTER INSERT ON blocks WHEN new.raw=0 BEGIN INSERT INTO terms(rowid,body,tail,pairs) VALUES(new.rowid,new.body,new.tail,new.pairs); END;
CREATE TRIGGER drop_term AFTER DELETE ON blocks WHEN old.raw=0 BEGIN INSERT INTO terms(terms,rowid,body,tail,pairs) VALUES('delete',old.rowid,old.body,old.tail,old.pairs); END;
COMMIT;`);
function run(sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).run(...args);
}
function one(sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).get(...args);
}
function all(sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).all(...args);
}
function tx(fn: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
const reason = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e);
  if (/\b(?:E[A-Z]{3,}|SQLITE_[A-Z_]+)\b|[A-Z]:\\|\/data\/documents\//.test(text)) {
    console.error('附件处理失败', text);
    return '附件存储或解析失败，请检查可用空间和服务日志。';
  }
  return text.slice(0, 260);
};
function save(bytes: Buffer) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (!existsSync(objectPath(hash))) writeFileSync(objectPath(hash), bytes, { flag: 'wx', mode: 0o600 });
  return hash;
}
const addResource = db.prepare('INSERT OR IGNORE INTO resources VALUES(?,?)');
function add(id: string, items: Member[], depth: number) {
  const directoryEntry = db.prepare('INSERT OR IGNORE INTO directory VALUES(?,?,?,?)');
  const names = new Set(all('SELECT path FROM files WHERE doc=?', id).map((r) => String(r.path).toLowerCase()));
  const folders = new Set(
    all('SELECT path FROM directory WHERE doc=? AND folder=1', id).map((r) => String(r.path).toLowerCase())
  );
  for (const item of items) {
    const path = item.path.toLowerCase();
    if (!validPath(item.path) || names.has(path)) throw new Error('资料中存在重名文件或无效路径。');
    names.add(path);
    const deferred = archive.test(item.path) && depth > 0;
    run(
      'INSERT INTO files(doc,path,hash,size,depth,state) VALUES(?,?,?,?,?,?)',
      id,
      item.path,
      item.hash,
      item.size,
      depth,
      deferred ? 'packed' : 'queued'
    );
    addResource.run(id, item.hash);
    const segments = item.path.split('/');
    let parent = '';
    for (const [i, name] of segments.entries()) {
      const path = parent ? parent + '/' + name : name;
      directoryEntry.run(id, parent, path, Number(i < segments.length - 1));
      parent = path;
    }
  }
  for (const path of names) {
    const segments = path.split('/');
    while (segments.length > 1) {
      segments.pop();
      const ancestor = segments.join('/');
      if (names.has(ancestor) && !folders.has(ancestor)) throw new Error('目录与文件同名。');
    }
  }
}
function pageMeta(
  id: string,
  path: string,
  page: number,
  label: string,
  images: string[],
  dimension?: string,
  heading?: string
) {
  for (const hash of images) addResource.run(id, hash);
  run(
    'INSERT OR REPLACE INTO pages VALUES(?,?,?,?,?,?,?)',
    id,
    path,
    page,
    label.slice(0, 180),
    JSON.stringify(images),
    dimension ?? null,
    heading?.slice(0, 500) ?? null
  );
}
const insert = db.prepare('INSERT INTO blocks VALUES(?,?,?,?,?,?,?,?,?,?)');
const han = /\p{Script=Han}/u;
function pairs(text: string) {
  const tokens = new Set<string>();
  let prev = '';
  for (const c of text) {
    if (prev && han.test(c)) tokens.add(prev + c);
    prev = han.test(c) ? c : '';
  }
  return [...tokens].join('|') + (tokens.size ? '|' : '');
}
// 块的 pos 和行号指向原始字符串。跨块最多保留一个查询长度的边界文字，不重复返回命中。
async function blocks(
  id: string,
  path: string,
  page: number,
  chunks: Iterable<string> | AsyncIterable<string>,
  raw = 0
) {
  let text = '',
    pos = 0,
    line = 1,
    heading = '',
    prev = '';
  const batch: SQLInputValue[][] = [];
  function flush() {
    tx(() => {
      for (const row of batch) insert.run(...row);
    });
    batch.length = 0;
  }
  function emit(n: number) {
    const body = text.slice(0, n);
    text = text.slice(n);
    const last = line + (body.match(/\n/g)?.length ?? 0);
    const edge = prev + body.slice(0, 300);
    batch.push([id, path, page, raw, pos, line, last, body, edge, raw || !indexed ? '' : pairs(prev.slice(-2) + body)]);
    prev = body.slice(-300);
    pos += body.length;
    line = last;
  }
  for await (const chunk of chunks) {
    if (!heading && chunk) heading = chunk.split('\n', 1)[0].slice(0, 500);
    text += chunk;
    while (text.length >= 16384) {
      const end = text.lastIndexOf('\n', 16383) + 1;
      emit(end >= 8192 ? end : /[\uD800-\uDBFF]/.test(text[16383]) ? 16383 : 16384);
      if (batch.length >= 16) {
        flush();
        await yieldThread();
      }
    }
  }
  if (text || !pos) emit(text.length);
  flush();
  return heading;
}
function clear(id: string, path?: string) {
  for (const table of ['blocks', 'pages'])
    run(`DELETE FROM ${table} WHERE doc=?${path ? ' AND path=?' : ''}`, id, ...(path ? [path] : []));
  if (!path)
    for (const table of ['directory', 'files', 'resources', 'packages'])
      run(`DELETE FROM ${table} WHERE ${table === 'packages' ? 'id' : 'doc'}=?`, id);
}
const passwords = new Map<string, string>();
const active = new Map<string, AbortController>();
const priority = new Map<string, number>();
const supported = new Set(documentsAccept.split(','));
const currentKey = (id: string, path: string) => id + ':' + path;
async function indexPdf(id: string, { path, hash }: Member, warn: (message: string) => void) {
  const job = await openPdf(hash, limits.pages);
  try {
    const doc = job.doc;
    run('UPDATE files SET pages=? WHERE doc=? AND path=?', doc.numPages, id, path);
    try {
      run('UPDATE files SET outline=? WHERE doc=? AND path=?', await bookmarks(doc), id, path);
    } catch (e) {
      warn(`${path}：书签无法读取：${reason(e)}`);
    }
    const waiting = new Set(Array.from({ length: doc.numPages }, (_, i) => i + 1));
    const key = currentKey(id, path);
    while (waiting.size) {
      const preferred = priority.get(key);
      priority.delete(key);
      const page = preferred && waiting.has(preferred) ? preferred : waiting.values().next().value!;
      waiting.delete(page);
      const text = await pdfText(doc, page);
      await blocks(id, path, page, [text]);
      pageMeta(id, path, page, `第 ${page} 页${text ? '' : ' · 仅图像'}`, [hash]);
      await yieldThread();
    }
  } finally {
    await job.close();
  }
}
async function indexArchive(id: string, file: Member, budget: Budget, depth: number) {
  const { path } = file;
  if (depth >= limits.depth) throw new Error('已达到嵌套层数限制，仅保留原件。');
  const inside = await unpack(file, budget);
  tx(() => {
    if (!inside.length) throw new Error('嵌套归档为空。');
    run('UPDATE directory SET folder=1 WHERE doc=? AND path=?', id, path);
    add(
      id,
      inside.map((m) => ({ ...m, path: path + '/' + m.path })),
      depth + 1
    );
    run('UPDATE packages SET remaining=? WHERE id=?', budget.left, id);
    pageMeta(id, path, 1, '压缩包', []);
  });
  await blocks(id, path, 1, [`包含 ${inside.length} 个文件，请按此路径列目录。`]);
}
function textEncoding(hash: string) {
  const fd = openSync(objectPath(hash), 'r');
  const bom = Buffer.alloc(2);
  try {
    readSync(fd, bom);
  } finally {
    closeSync(fd);
  }
  return bom[0] === 255 && bom[1] === 254 ? 'utf-16le' : bom[0] === 254 && bom[1] === 255 ? 'utf-16be' : 'utf8';
}
async function index(id: string, file: Member, depth: number) {
  const { path, hash } = file;
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  const warn = (message: string) => {
    const warnings: string[] = JSON.parse(String(one('SELECT warnings FROM packages WHERE id=?', id)!.warnings));
    if (warnings.length < 200 && !warnings.includes(message))
      run('UPDATE packages SET warnings=? WHERE id=?', JSON.stringify([...warnings, message]), id);
  };
  const compressed = archive.test(path) || ['.docx', '.xlsx', '.pptx'].includes(ext);
  const budget: Budget = {
    limits,
    count: compressed ? Number(one('SELECT count(*) n FROM files WHERE doc=?', id)!.n) : 0,
    left: compressed ? Number(one('SELECT remaining FROM packages WHERE id=?', id)!.remaining) : 0,
    password: passwords.get(currentKey(id, path)),
    signal: AbortSignal.timeout(300000),
  };
  clear(id, path);
  try {
    if (archive.test(path)) {
      await indexArchive(id, file, budget, depth);
    } else if (ext === '.pdf') {
      await indexPdf(id, file, warn);
    } else if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
      let page = 0;
      for await (const part of office(file, budget, warn)) {
        if (!page) run('UPDATE files SET pages=? WHERE doc=? AND path=?', part.total, id, path);
        const head = await blocks(id, path, ++page, part.text);
        pageMeta(
          id,
          path,
          page,
          part.label,
          part.pictures,
          part.dimension ?? undefined,
          ext === '.xlsx' ? head : undefined
        );
      }
      run('UPDATE packages SET remaining=? WHERE id=?', budget.left, id);
    } else if (raster.test(path)) {
      if (ext === '.svg') await blocks(id, path, 1, textStream(objectPath(hash), 'utf8'));
      pageMeta(id, path, 1, '图片', [hash]);
    } else if (['.md', '.markdown', '.html', '.htm'].includes(ext) && file.size <= 24 * MB) {
      const doc = await markup(
        file,
        (p) => one('SELECT hash FROM files WHERE doc=? AND path=?', id, p)?.hash as string | undefined,
        save,
        warn
      );
      await blocks(id, path, 1, [doc.text]);
      if (doc.source !== undefined) await blocks(id, path, 1, [doc.source], 1);
      pageMeta(id, path, 1, '正文', doc.pictures);
      const titles = doc.text.match(/^#{1,6} .{1,160}$/gm);
      if (titles) run('UPDATE files SET outline=? WHERE doc=? AND path=?', titles.slice(0, 300).join('\n'), id, path);
    } else if (supported.has(ext)) {
      if (['.md', '.markdown', '.html', '.htm'].includes(ext)) warn(`${path}：大型标记文件按源码分块读取。`);
      const encoding = textEncoding(hash);
      try {
        await blocks(id, path, 1, textStream(objectPath(hash), encoding));
      } catch (e) {
        if (encoding !== 'utf8' || (e as NodeJS.ErrnoException).code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw e;
        clear(id, path);
        await blocks(id, path, 1, textStream(objectPath(hash), 'gb18030'));
      }
      pageMeta(id, path, 1, '正文', []);
    } else throw new Error('暂不支持此格式，仅保留原件。');
  } finally {
    if (compressed) run('UPDATE packages SET remaining=MIN(remaining,?) WHERE id=?', Math.max(0, budget.left), id);
  }
}
let working = false;
let urgent: { id: string; path: string } | undefined;
async function drain() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const row =
        (urgent && one("SELECT * FROM files WHERE doc=? AND path=? AND state='queued'", urgent.id, urgent.path)) ??
        one("SELECT * FROM files WHERE state='queued' LIMIT 1");
      urgent = undefined;
      if (!row) break;
      const id = String(row.doc),
        path = String(row.path);
      run("UPDATE files SET state='reading' WHERE doc=? AND path=?", id, path);
      const key = currentKey(id, path);
      try {
        // 归档目录与子项在同一事务内保存。重启时若目录已提交，不再解压、扣减配额或重复插入。
        const expanded =
          archive.test(path) && one('SELECT 1 FROM directory WHERE doc=? AND path=? AND folder=1', id, path);
        if (expanded) {
          clear(id, path);
          await blocks(id, path, 1, ['压缩包已展开。']);
          pageMeta(id, path, 1, '压缩包', []);
        } else {
          await index(id, { path, size: Number(row.size), hash: String(row.hash) }, Number(row.depth));
        }
        run("UPDATE files SET state='ready',problem=NULL WHERE doc=? AND path=?", id, path);
      } catch (e) {
        clear(id, path);
        run("UPDATE files SET state='failed',problem=? WHERE doc=? AND path=?", reason(e), id, path);
      } finally {
        priority.delete(key);
        passwords.delete(key);
      }
      await yieldThread();
    }
  } finally {
    working = false;
  }
}
function expand(id: string, path: string) {
  if (run("UPDATE files SET state='queued' WHERE doc=? AND path=? AND state='packed'", id, path).changes) {
    urgent = { id, path };
    void drain();
  }
}
async function migrate() {
  const legacy = new DatabaseSync('data/message-state.db', { readOnly: true });
  try {
    for (const { id } of legacy.prepare('SELECT id FROM documents WHERE length(original)>0').all()) {
      if (one('SELECT 1 FROM packages WHERE id=?', id)) continue;
      const hash = save(
        Buffer.from(legacy.prepare('SELECT original FROM documents WHERE id=?').get(id)!.original as Uint8Array)
      );
      clear(String(id));
      for (const row of legacy.prepare('SELECT * FROM document_pages WHERE doc=? ORDER BY rowid').iterate(id)) {
        const path = String(row.path),
          page = Number(row.page);
        if (page === 1) {
          const parts = path.split('/');
          let parent = '';
          for (const [i, name] of parts.entries()) {
            const value = parent ? parent + '/' + name : name;
            run('INSERT OR IGNORE INTO directory VALUES(?,?,?,?)', id, parent, value, Number(i < parts.length - 1));
            parent = value;
          }
        }
        run(
          `INSERT INTO files(doc,path,pages,state,size,depth) VALUES(?,?,?,'ready',0,0) ON CONFLICT(doc,path) DO UPDATE SET pages=max(pages,excluded.pages)`,
          id,
          path,
          page
        );
        const pictures = legacy
          .prepare('SELECT bytes FROM document_pictures WHERE doc=? AND path=? AND page=? ORDER BY picture')
          .all(id, path, page)
          .map((p) => save(Buffer.from(p.bytes as Uint8Array)));
        await blocks(String(id), path, page, [String(row.body)]);
        if (row.source != null) await blocks(String(id), path, page, [String(row.source)], 1);
        pageMeta(String(id), path, page, String(row.label), pictures);
      }
      addResource.run(id, hash);
      run(
        'INSERT INTO packages VALUES(?,?,0,?)',
        id,
        hash,
        legacy.prepare('SELECT warnings FROM documents WHERE id=?').get(id)!.warnings
      );
    }
  } finally {
    legacy.close();
  }
}
function sweepFiles(protectedUploads: string[]) {
  const keep = new Set(protectedUploads);
  const cutoff = Date.now() - 86400000;
  const used = db.prepare('SELECT 1 FROM resources WHERE hash=? LIMIT 1');
  function shouldKeep(dir: string, name: string) {
    if (dir === stage && (active.has(name) || keep.has(name))) return true;
    if (dir === objects && (!/^[a-f0-9]{64}$/.test(name) || used.get(name))) return true;
    if (dir === previews && !/^[a-f0-9]{64}-\d+\.jpg$/.test(name)) return true;
    return false;
  }
  for (const dir of [objects, previews, stage]) {
    if (dir === objects && (active.size || working)) continue;
    for (const name of readdirSync(dir)) {
      if (shouldKeep(dir, name)) continue;
      const path = join(dir, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (!info || info.mtimeMs >= cutoff) continue;
      if (dir === stage && info.isDirectory() && /^(?:decode|package)-[a-zA-Z0-9]{6}$/.test(name)) {
        if (!active.size && !working) rmSync(path, { recursive: true, force: true });
        continue;
      }
      if (!info.isFile() || (dir === stage && !/^[a-f0-9-]{36}$/.test(name))) continue;
      unlinkSync(path);
    }
  }
}
function sweep(ids: string[], protectedUploads: string[]) {
  const removed: string[] = [];
  for (const id of ids) {
    if (active.has(id) || one("SELECT 1 FROM files WHERE doc=? AND state='reading'", id)) continue;
    tx(() => clear(id));
    for (const key of passwords.keys()) if (key.startsWith(id + ':')) passwords.delete(key);
    removed.push(id);
  }
  sweepFiles(protectedUploads);
  return removed;
}
function owners() {
  const drafts = new DatabaseSync('data/drafts.db', { readOnly: true });
  try {
    const result: { session: string; doc: string }[] = [];
    const refs = drafts.prepare(`SELECT session_id,content_json FROM messages
      WHERE role='user' AND model_state_json IS NOT NULL AND json_extract(model_state_json,'$.reference.source')=?`);
    for (const row of refs.iterate('moji.attachment')) {
      const content = JSON.parse(String(row.content_json));
      result.push({ session: String(row.session_id), doc: documentRef.parse(JSON.parse(content[0].text)).id });
    }
    return result;
  } finally {
    drafts.close();
  }
}
// Include inactive leaves and fork copies. A UUID mentioned in other text can only retain an extra version.
function referencedVersions(candidates: string[]) {
  const remaining = new Set(candidates);
  const drafts = new DatabaseSync('data/drafts.db', { readOnly: true });
  try {
    const rows = drafts.prepare(`SELECT content_json FROM messages WHERE instr(content_json, 'version') > 0`);
    for (const row of rows.iterate()) {
      for (const match of String(row.content_json).matchAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g)) {
        remaining.delete(match[0]);
      }
      if (!remaining.size) break;
    }
    return candidates.filter((id) => !remaining.has(id));
  } finally {
    drafts.close();
  }
}
const commands = {
  owners,
  referencedVersions,
  async init() {
    await migrate();
    run("UPDATE files SET state='queued' WHERE state='reading'");
    void drain();
  },
  async finish(id: string, plan: UploadPlan, password?: string) {
    if (active.size >= 2) throw new Error('正在整理其他附件，请稍后重试。');
    if (active.has(id)) throw new Error('正在处理上传，请稍后重试。');
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const existing = one('SELECT original FROM packages WHERE id=?', id);
      if (existing) return Number(one('SELECT count(*) n FROM files WHERE doc=?', id)!.n);
      const budget: Budget = {
        limits,
        left: limits.expanded,
        count: 0,
        password,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]),
      };
      const result = await originals(join(stage, id), plan, budget);
      controller.signal.throwIfAborted();
      tx(() => {
        run(
          'INSERT INTO packages VALUES(?,?,?,?)',
          id,
          result.original,
          budget.left,
          JSON.stringify(plan.skipped ? ['已跳过隐藏项目和依赖目录。'] : [])
        );
        addResource.run(id, result.original);
        add(id, result.members, result.depth);
      });
      void drain();
      return result.members.length;
    } finally {
      active.delete(id);
    }
  },
  cancel(id: string) {
    active.get(id)?.abort();
  },
  unlock(id: string, path: string, password: string) {
    if (
      !archive.test(path) ||
      !run(
        `UPDATE files SET problem=NULL,state='queued'
      WHERE doc=? AND path=? AND depth<? AND state='failed' AND instr(problem,'密码')>0`,
        id,
        path,
        limits.depth
      ).changes
    )
      throw new Error('当前文件无需重新解锁，请刷新目录。');
    passwords.set(currentKey(id, path), password);
    urgent = { id, path };
    void drain();
  },
  ...readerQueries(db, limits, indexed, expand, (id, path, page) => {
    urgent = { id, path };
    priority.set(currentKey(id, path), page);
  }),
  sweep,
  original(id: string) {
    return one('SELECT original FROM packages WHERE id=?', id)?.original;
  },
};
export type ReaderCommands = typeof commands;
port.on('message', async ({ seq, action, args }: { seq: number; action: keyof ReaderCommands; args: unknown[] }) => {
  try {
    const fn = commands[action] as unknown as (...args: unknown[]) => unknown;
    port.postMessage({ seq, value: await fn(...args) });
  } catch (e) {
    port.postMessage({ seq, error: reason(e) });
  }
});
