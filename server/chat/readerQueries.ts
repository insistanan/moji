import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { archive, MB, type Hit, type Limits } from '@shared/documents.ts';
import { visual } from './formats.ts';

export function readerQueries(
  db: DatabaseSync,
  limits: Limits,
  indexed: boolean,
  expand: (id: string, path: string) => void,
  prioritize: (id: string, path: string, page: number) => void
) {
  const han = /\p{Script=Han}/u;
  function one(sql: string, ...args: SQLInputValue[]) {
    return db.prepare(sql).get(...args);
  }
  function all(sql: string, ...args: SQLInputValue[]) {
    return db.prepare(sql).all(...args);
  }

  function progress(id: string) {
    return one(
      `SELECT count(*) total,coalesce(sum(state IN ('queued','reading')),0) pending,
      coalesce(sum(state='failed'),0) failed FROM files WHERE doc=?`,
      id
    );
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
      ? (entries.find((row) => row.path === path) ??
        one(`SELECT ${fields} FROM files WHERE doc=? AND path=?`, id, path))
      : undefined;
    if (path && !selected) throw new Error('未找到指定文件。');
    return {
      ...progress(id),
      selected,
      entries: entries.slice(0, 50),
      next: entries.length > 50 ? offset + 50 : undefined,
      warnings: JSON.parse(String(record.warnings)),
    };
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
  function readRange(q: Read, path: string) {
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
    return { start, end, left, right };
  }
  function canReadPartial(q: Read, path: string, page: number, state: unknown) {
    const { id } = q;
    return !(
      state !== 'reading' ||
      page !== 1 ||
      q.view === 'visual' ||
      q.view === 'source' ||
      q.cells ||
      /\.(?:pdf|pptx|docx|xlsx|html?|md|markdown|svg)$/i.test(path) ||
      !one('SELECT 1 FROM blocks WHERE doc=? AND path=? AND page=1 AND raw=0 LIMIT 1', id, path)
    );
  }
  function readBlocks(q: Read, path: string, page: number, raw: number) {
    const { id } = q;
    const offset = q.offset ?? 0;
    const { start, end, left, right } = readRange(q, path);
    const params = [id, path, page, raw];
    const first = one(
      'SELECT pos,line,body FROM blocks WHERE doc=? AND path=? AND page=? AND raw=? AND last>=? ORDER BY last,pos LIMIT 1',
      ...params,
      start
    );
    if (!first) return { line: start };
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
    return { text, line, left, right };
  }

  function pageText(q: Read, path: string, page: number, complete: boolean) {
    const { id } = q;
    const source = !!one('SELECT 1 FROM blocks WHERE doc=? AND path=? AND page=? AND raw=1 LIMIT 1', id, path, page);
    const raw = Number(source && q.view === 'source');
    const offset = q.offset ?? 0;
    const { text: rawText, line, left, right } = readBlocks(q, path, page, raw);
    if (rawText === undefined) return complete ? { source, text: '', line, next: undefined } : undefined;
    if (!complete && rawText.length <= q.limit) return;
    let text = rawText;
    if (right)
      text = text
        .split('\n')
        .map((row) => row.split('\t').slice(left, right).join('\t'))
        .join('\n')
        .slice(offset);
    return {
      source,
      view: raw ? 'source' : 'text',
      line,
      text: text.slice(0, q.limit),
      next: text.length > q.limit ? offset + q.limit : undefined,
    };
  }
  function pageOutline(q: Read, path: string, pages: number, file: NonNullable<ReturnType<typeof one>>) {
    const { id } = q;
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
  }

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
    if (q.view === 'outline') return pageOutline(q, path, pages, file);
    const pending = { id, path, page, pages, pending: true };
    if (!meta) {
      if (!q.path && file.state === 'packed') return { id, path, page, pages, state: 'packed' };
      if (file.state === 'ready' || (pages > 1 && page > pages)) throw new Error(`没有此页，共 ${pages} 页。`);
      prioritize(id, path, page);
      // 文本首批索引提交后即可读。只返回已有的完整范围，避免将暂时的块尾当成全文结尾。
      if (!canReadPartial(q, path, page, file.state)) return pending;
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
    const excerpt = pageText(q, path, page, !!meta);
    return excerpt ? { ...base, ...excerpt } : pending;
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

  return { progress, catalog, listing, read: boundedRead, search };
}
