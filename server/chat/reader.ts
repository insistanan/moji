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
  type Hit,
  type Limits,
  type UploadPlan,
} from '../../shared/documents.ts';
import { root, stage, objects, previews, objectPath, originals, unpack, type Budget, type Member } from './archive.ts';
import { bookmarks, markup, office, openPdf, pdfText, textStream, visual } from './formats.ts';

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
    } else if (ext === '.pdf') {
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
      const doc = markup(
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
      const fd = openSync(objectPath(hash), 'r');
      const bom = Buffer.alloc(2);
      try {
        readSync(fd, bom);
      } finally {
        closeSync(fd);
      }
      const encoding =
        bom[0] === 255 && bom[1] === 254 ? 'utf-16le' : bom[0] === 254 && bom[1] === 255 ? 'utf-16be' : 'utf8';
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
function catalog(id: string, path: string | undefined, filename: string | undefined, offset: number) {
  const record = one('SELECT warnings FROM packages WHERE id=?', id);
  if (!record) throw new Error('附件索引不可用。');
  const fields = 'path,pages,size,state,problem';
  const entries = filename
    ? all(
        `SELECT ${fields} FROM files WHERE doc=? AND instr(lower(path),lower(?))>0 ORDER BY path LIMIT 51 OFFSET ?`,
        id,
        filename,
        offset
      )
    : all(`SELECT ${fields} FROM files WHERE doc=? ORDER BY path LIMIT 51 OFFSET ?`, id, offset);
  const selected = path
    ? (entries.find((row) => row.path === path) ?? one(`SELECT ${fields} FROM files WHERE doc=? AND path=?`, id, path))
    : undefined;
  if (path && !selected) throw new Error('未找到指定文件。');
  return {
    ...commands.progress(id),
    selected,
    entries: entries.slice(0, 50),
    next: entries.length > 50 ? offset + 50 : undefined,
    warnings: JSON.parse(String(record.warnings)),
  };
}
function expand(id: string, path: string) {
  if (run("UPDATE files SET state='queued' WHERE doc=? AND path=? AND state='packed'", id, path).changes) {
    urgent = { id, path };
    void drain();
  }
}
function listing(id: string, folder: string | undefined, match: string | undefined, offset: number) {
  if (folder && archive.test(folder)) {
    expand(id, folder);
    const item = one('SELECT state,problem FROM files WHERE doc=? AND path=?', id, folder);
    if (item?.problem) throw new Error(String(item.problem));
    if (item && item.state !== 'ready') return { id, folder, pending: true, files: [] };
  }
  if (!match) {
    const rows = all(
      `SELECT d.path,d.folder,f.pages,f.size,f.state,f.problem FROM directory d LEFT JOIN files f
      ON d.doc=f.doc AND d.path=f.path WHERE d.doc=? AND d.parent=? ORDER BY d.path LIMIT 31 OFFSET ?`,
      id,
      folder ?? '',
      offset
    );
    return {
      id,
      files: rows.slice(0, 30).map((row) => (row.folder ? { directory: row.path } : row)),
      next: rows.length > 30 ? offset + 30 : undefined,
    };
  }
  const prefix = folder ? folder + '/' : '';
  const rows = all(
    'SELECT path,pages,size,state,problem FROM files WHERE doc=? AND instr(path,?)=1 AND instr(lower(path),lower(?))>0 ORDER BY path LIMIT 31 OFFSET ?',
    id,
    prefix,
    match,
    offset
  );
  return { id, files: rows.slice(0, 30), next: rows.length > 30 ? offset + 30 : undefined };
}
function search(ids: string[], query: string, path: string | undefined, offset: number, library = false) {
  const key = query.toLowerCase();
  const chars = Array.from(key);
  const double = chars.length === 2 && chars.every((c) => han.test(c));
  const use = indexed && (double || chars.length >= 3);
  const phrase =
    (double ? 'pairs : ' : '{body tail} : ') + '"' + (double ? key + '|' : key).replaceAll('"', '""') + '"';
  const where =
    `raw=0 AND doc IN (SELECT value FROM json_each(?)) AND (? IS NULL OR path=?) AND ` +
    (use
      ? 'rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)'
      : '(instr(lower(body),lower(?))>0 OR instr(lower(tail),lower(?))>0)');
  const args = [JSON.stringify(ids), path ?? null, path ?? null, ...(use ? [phrase] : [query, query])];
  if (library) return all(`SELECT DISTINCT doc FROM blocks WHERE ${where}`, ...args).map((r) => r.doc);
  const incomplete = !!one(
    "SELECT 1 FROM files WHERE doc IN (SELECT value FROM json_each(?)) AND (? IS NULL OR path=?) AND state<>'ready' LIMIT 1",
    ...args.slice(0, 3)
  );
  const hits: Hit[] = [];
  let seen = 0;
  for (const row of db
    .prepare(`SELECT doc,path,page,line,pos,body,tail FROM blocks WHERE ${where} ORDER BY rowid`)
    .iterate(...args)) {
    const body = String(row.body),
      prefix = Number(row.pos) ? String(row.tail).slice(0, -Math.min(300, body.length)) : '';
    const text = prefix + body;
    const lower = text.toLowerCase();
    for (
      let at = lower.indexOf(key, Math.max(0, prefix.length - key.length + 1));
      at >= 0;
      at = lower.indexOf(key, at + key.length)
    ) {
      if (seen++ < offset) continue;
      if (hits.length === 10) return { hits, next: offset + 10, incomplete };
      hits.push({
        id: String(row.doc),
        path: String(row.path),
        page: Number(row.page),
        line:
          Number(row.line) +
          (at >= prefix.length
            ? body.slice(0, at - prefix.length).split('\n').length - 1
            : 1 - prefix.slice(at).split('\n').length),
        excerpt: text.slice(Math.max(0, at - 90), at + key.length + 100),
      });
    }
  }
  return { hits, incomplete };
}
type Read = {
  id: string;
  path?: string;
  page?: number;
  line?: number;
  endLine?: number;
  offset?: number;
  cells?: string;
  picture?: number;
  view?: string;
  region?: number[];
  limit: number;
};
async function read(q: Read) {
  const { id } = q;
  const page = q.page ?? 1;
  const file = q.path
    ? one('SELECT * FROM files WHERE doc=? AND path=?', id, q.path)
    : one('SELECT * FROM files WHERE doc=? ORDER BY rowid LIMIT 1', id);
  if (!file) throw new Error('文件不存在。');
  const path = String(file.path),
    pages = Number(file.pages);
  if (file.problem) throw new Error(String(file.problem));
  if (file.state === 'packed' && q.path) expand(id, path);
  const meta = one('SELECT * FROM pages WHERE doc=? AND path=? AND page=?', id, path, page);
  if (q.view === 'outline')
    return {
      id,
      path,
      pages,
      state: file.state,
      outline: String(file.outline ?? '').slice(q.offset ?? 0, (q.offset ?? 0) + q.limit),
      sections: all(
        'SELECT page,label,dimension,heading FROM pages WHERE doc=? AND path=? ORDER BY page LIMIT 15 OFFSET ?',
        id,
        path,
        q.offset ?? 0
      ),
    };
  const pending = { id, path, page, pages, pending: true };
  if (!meta) {
    if (!q.path && file.state === 'packed') return { id, path, page, pages, state: 'packed' };
    if (file.state === 'ready' || (pages > 1 && page > pages)) throw new Error(`没有此页，共 ${pages} 页。`);
    urgent = { id, path };
    priority.set(currentKey(id, path), page);
    // 文本首批索引提交后即可读。只返回已有的完整范围，避免将暂时的块尾当成全文结尾。
    if (
      file.state !== 'reading' ||
      page !== 1 ||
      q.view === 'visual' ||
      q.view === 'source' ||
      q.cells ||
      /\.(?:pdf|pptx|docx|xlsx|html?|md|markdown|svg)$/i.test(path) ||
      !one('SELECT 1 FROM blocks WHERE doc=? AND path=? AND page=1 AND raw=0 LIMIT 1', id, path)
    )
      return pending;
  }
  const images: string[] = JSON.parse(String(meta?.images ?? '[]'));
  const base = {
    id,
    path,
    page,
    pages,
    label: meta?.label ?? '正文 · 索引中',
    pictures: images.length,
    dimension: meta?.dimension,
    heading: meta?.heading,
    incomplete: !meta || undefined,
  };
  if (q.view === 'visual') {
    const hash = images[(q.picture ?? 1) - 1];
    if (!hash) throw new Error('没有对应图片。');
    const bytes = await visual(hash, page, /\.pdf$/i.test(path) && hash === file.hash, limits.pages, q.region);
    return { ...base, picture: q.picture ?? 1, data: bytes.toString('base64') };
  }
  const source = !!one('SELECT 1 FROM blocks WHERE doc=? AND path=? AND page=? AND raw=1 LIMIT 1', id, path, page);
  const raw = Number(source && q.view === 'source');
  const offset = q.offset ?? 0;
  let start = q.line ?? 1,
    end = q.endLine ?? Number.MAX_SAFE_INTEGER;
  let left = 0,
    right = 0;
  if (q.cells) {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(q.cells);
    if (!match || !/\.(xlsx|tsv)$/i.test(path)) throw new Error('请对工作表或 TSV 使用 A1:D20 格式。');
    const col = (s: string) => [...s.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    left = col(match[1]) - 1;
    right = col(match[3]);
    start = Number(match[2]);
    end = Number(match[4]);
    if (right <= left || right > 16384 || end - start > 4999) throw new Error('请缩小单元格范围，每次最多 5000 行。');
  }
  if (end < start) throw new Error('行号范围无效。');
  const params = [id, path, page, raw];
  const first = one(
    'SELECT pos,line,body FROM blocks WHERE doc=? AND path=? AND page=? AND raw=? AND last>=? ORDER BY last,pos LIMIT 1',
    ...params,
    start
  );
  if (!first) return meta ? { ...base, source, text: '', line: start, next: undefined } : pending;
  const body = String(first.body);
  let skip = 0;
  for (let n = Number(first.line); n < start; n++) skip = body.indexOf('\n', skip) + 1;
  const from = Number(first.pos) + skip + (right ? 0 : offset);
  const previous = one(
    'SELECT pos FROM blocks WHERE doc=? AND path=? AND page=? AND raw=? AND pos<=? ORDER BY pos DESC LIMIT 1',
    ...params,
    from
  );
  let text = '',
    line = start;
  const rows = db
    .prepare(
      'SELECT pos,line,body FROM blocks WHERE doc=? AND path=? AND page=? AND raw=? AND pos>=? AND line<=? ORDER BY pos'
    )
    .iterate(...params, previous!.pos, end);
  for (const row of rows) {
    const part = String(row.body),
      cut = Math.max(0, from - Number(row.pos));
    const n = Number(row.line) + part.slice(0, cut).split('\n').length - 1;
    if (n > end) break;
    if (!text) line = n;
    const value = part.slice(cut);
    const pieces = value.split('\n');
    text += pieces.slice(0, end - n + 1).join('\n');
    if (pieces.length > end - n + 1 || (!right && text.length > q.limit)) break;
    if (right && text.length > 16 * MB) throw new Error('所选区域跨度过大，请减少行数。');
  }
  if (!meta && text.length <= q.limit) return pending;
  if (right)
    text = text
      .split('\n')
      .map((row) => row.split('\t').slice(left, right).join('\t'))
      .join('\n')
      .slice(offset);
  return {
    ...base,
    source,
    view: raw ? 'source' : 'text',
    line,
    text: text.slice(0, q.limit),
    next: text.length > q.limit ? offset + q.limit : undefined,
  };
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
function sweep(ids: string[], protectedUploads: string[]) {
  const removed: string[] = [];
  for (const id of ids) {
    if (active.has(id) || one("SELECT 1 FROM files WHERE doc=? AND state='reading'", id)) continue;
    tx(() => clear(id));
    for (const key of passwords.keys()) if (key.startsWith(id + ':')) passwords.delete(key);
    removed.push(id);
  }
  const keep = new Set(protectedUploads);
  const cutoff = Date.now() - 86400000;
  const used = db.prepare('SELECT 1 FROM resources WHERE hash=? LIMIT 1');
  for (const dir of [objects, previews, stage]) {
    if (dir === objects && (active.size || working)) continue;
    for (const name of readdirSync(dir)) {
      if (dir === stage && (active.has(name) || keep.has(name))) continue;
      if (dir === objects && (!/^[a-f0-9]{64}$/.test(name) || used.get(name))) continue;
      if (dir === previews && !/^[a-f0-9]{64}-\d+\.jpg$/.test(name)) continue;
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
let renders = Promise.resolve();
function boundedRead(q: Read) {
  if (q.view !== 'visual') return read(q);
  const result = renders.then(() => read(q));
  renders = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}
const commands = {
  owners,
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
  progress(id: string) {
    return one(
      `SELECT count(*) total,coalesce(sum(state IN ('queued','reading')),0) pending,
      coalesce(sum(state='failed'),0) failed FROM files WHERE doc=?`,
      id
    );
  },
  catalog,
  listing,
  read: boundedRead,
  search,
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
