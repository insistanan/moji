import { useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, FolderOpen } from 'lucide-react';
import {
  archive,
  type Catalog,
  type CatalogEntry,
  type DocumentHandle,
  type DocumentLocation,
  type Excerpt,
  type Matches,
} from '../../../shared/documents.ts';
import { describe, request } from '../api.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { TransferContext, type Material } from './References.tsx';
import { canUnlock, saveDocument, type LocalDocument } from './documents.ts';
import './documents.css';

export function documentMaterial(doc: DocumentHandle): Material {
  return {
    title: doc.name,
    category: '附件',
    body: `${doc.name} · ${doc.count} 个文件`,
    original: { id: doc.id, name: doc.name, document: doc },
  };
}
async function download(doc: DocumentHandle) {
  const { key } = await request<{ key: string }>('documents/download', doc);
  const link = document.createElement('a');
  link.href = '/api/documents/download/' + encodeURIComponent(key);
  link.download = doc.name;
  link.click();
}
type Props = {
  doc: DocumentHandle | LocalDocument;
  location?: DocumentLocation;
  session?: string;
  node?: string;
  explore?: (quote: string) => void;
  relay?: (node: string, selection: string) => void;
  saved?: boolean;
};
function useProgress(doc: LocalDocument | DocumentHandle) {
  const [, update] = useState(0);
  useEffect(() => {
    if (!('snapshot' in doc)) return;
    const renew = () => update((n) => n + 1);
    doc.listeners.add(renew);
    renew();
    return () => {
      doc.listeners.delete(renew);
    };
  }, [doc]);
}
export function UploadStatus({ doc }: { doc: LocalDocument }) {
  useProgress(doc);
  return doc.progress ? (
    <>
      <small role="status">{doc.progress}</small>
      <button type="button" onClick={() => doc.cancel?.()}>
        暂停
      </button>
    </>
  ) : null;
}
export function DocumentButton(props: Props) {
  const { doc, location } = props;
  useProgress(doc);
  const [open, setOpen] = useState(false);
  const remote = 'snapshot' in doc ? doc.saved : doc;
  const { name, count } =
    'snapshot' in doc ? (doc.saved ?? { name: doc.snapshot.name, count: doc.snapshot.entries.length }) : doc;
  const title = location
    ? `${location.path} · 第 ${location.page} 页${location.line ? ` · 行 ${location.line}` : ''}`
    : name;
  return (
    <>
      <button className="document-link" title={title} onClick={() => setOpen(true)}>
        {count > 1 ? <FolderOpen /> : <FileText />}
        <span>{title}</span>
        {!location && count > 1 && <small>{count} 个文件</small>}
      </button>
      {'snapshot' in doc && <UploadStatus doc={doc} />}
      {open &&
        createPortal(
          remote ? (
            <Reader key={remote.id} {...props} doc={remote} close={() => setOpen(false)} />
          ) : (
            <Local doc={doc as LocalDocument} close={() => setOpen(false)} />
          ),
          document.body
        )}
    </>
  );
}
export function Password({ doc }: { doc: LocalDocument }) {
  useProgress(doc);
  return !doc.saved && canUnlock(doc) ? (
    <input
      type="password"
      aria-label="解压密码"
      autoComplete="off"
      maxLength={512}
      placeholder="解压密码（如有）"
      value={doc.password ?? ''}
      disabled={!!doc.cancel}
      onChange={(e) => {
        doc.password = e.target.value;
        for (const notify of doc.listeners) notify();
      }}
    />
  ) : null;
}
function Local({ doc, close }: { doc: LocalDocument; close: () => void }) {
  useProgress(doc);
  const [error, report] = useState('');
  const [start, move] = useState(0);
  const files = doc.plan.entries;
  return (
    <Dialog name="待发送的附件" close={close}>
      <div className="document-reader">
        <h2>{doc.plan.name}</h2>
        <div className="document-body">
          {files.slice(start, start + 50).map((f) => (
            <p key={f.path}>
              {f.path} · {Math.ceil(f.size / 1024)} KiB
            </p>
          ))}
        </div>
        {files.length > 50 && (
          <div className="document-bar">
            <button disabled={!start} onClick={() => move(start - 50)}>
              上一批
            </button>
            {start + 1}–{Math.min(files.length, start + 50)} / {files.length}
            <button disabled={start + 50 >= files.length} onClick={() => move(start + 50)}>
              下一批
            </button>
          </div>
        )}
        {doc.snapshot.warnings.map((w) => (
          <small key={w}>{w}</small>
        ))}
        <Password doc={doc} />
        <small>预览需要先上传到当前服务，不会发送给模型。</small>
        {error && <p role="alert">{error}</p>}
        <UploadStatus doc={doc} />
        <button
          className="pill"
          disabled={!!doc.cancel}
          onClick={() => {
            report('');
            void saveDocument(doc).catch((e) => report(describe(e)));
          }}
        >
          上传并预览
        </button>
      </div>
    </Dialog>
  );
}

type Directory = Catalog & { selected?: CatalogEntry; next?: number; failed: number };
type Position = { path: string; page: number; line: number; offset: number; source: boolean; picture: number };
// 位置只在当前页面保留，按对话隔离，不包含访问票据。
const positions = new Map<string, Position>();
function Reader({
  doc,
  session,
  node,
  location,
  explore,
  relay,
  saved,
  close,
}: Omit<Props, 'doc'> & { doc: DocumentHandle; close: () => void }) {
  const transfer = useContext(TransferContext);
  const storageKey = `${session ?? (saved ? 'library' : 'draft')}:${doc.id}`;
  const [initial] = useState(() => (location ? undefined : positions.get(storageKey)));
  const [catalog, setCatalog] = useState<Directory>();
  const [filter, setFilter] = useState('');
  const [fileStart, setFileStart] = useState(0);
  const [revision, refresh] = useState(0);
  const [path, choose] = useState(location?.path ?? initial?.path);
  const [page, go] = useState(location?.page ?? initial?.page ?? 1);
  const [line, locate] = useState(location?.line ?? initial?.line ?? 1);
  const [source, toggle] = useState(location?.source ?? initial?.source ?? false);
  const [offset, seek] = useState(initial?.offset ?? 0);
  const [picture, flip] = useState(initial?.picture ?? 1);
  const [selection, select] = useState('');
  const [error, report] = useState('');
  const [query, search] = useState('');
  const [start, more] = useState(0);
  const [hits, show] = useState<Matches>();
  const [current, setPage] = useState<Excerpt>();
  const [image, setImage] = useState<string>();
  const [expanded, expand] = useState<string>();
  const [outline, setOutline] = useState<string[]>([]);
  const body = useRef<HTMLDivElement>(null);
  const entry =
    catalog?.entries.find((e) => e.path === path) ?? (catalog?.selected?.path === path ? catalog?.selected : undefined);
  const key = query.trim();
  const packed = entry?.state === 'packed' && expanded !== path;
  const problem = entry?.problem;
  const locked = !!path && archive.test(path) && problem?.includes('密码');
  const filename = filter.trim();
  useEffect(() => {
    const job = new AbortController();
    let timer: number;
    async function load() {
      try {
        const data = await request<Directory>(
          'documents/view',
          { ...doc, path, filename: filename || undefined, offset: fileStart },
          job.signal
        );
        if (job.signal.aborted) return;
        setCatalog(data);
        if (!path && data.entries.length) choose(data.entries[0].path);
        if (data.pending) timer = window.setTimeout(load, 3000);
      } catch (e) {
        if (!job.signal.aborted) report(describe(e));
      }
    }
    timer = window.setTimeout(load, filename ? 200 : 0);
    return () => {
      job.abort();
      clearTimeout(timer);
    };
  }, [doc.id, path, filename, fileStart, revision]);
  useEffect(() => {
    if (!key) return;
    const job = new AbortController();
    show(undefined);
    report('');
    const timer = window.setTimeout(
      () =>
        void request<Matches>('documents/search', { ...doc, query: key, offset: start }, job.signal).then(
          (data) => {
            if (!job.signal.aborted) show(data);
          },
          (e) => {
            if (!job.signal.aborted) report(describe(e));
          }
        ),
      250
    );
    return () => {
      clearTimeout(timer);
      job.abort();
    };
  }, [doc.id, key, start, catalog?.pending]);
  useEffect(() => {
    setOutline([]);
    if (!path || !/\.(pdf|md|markdown)$/i.test(path) || problem) return;
    const job = new AbortController();
    request<{ outline: string }>('documents/page', { ...doc, path, page: 1, view: 'outline' }, job.signal).then(
      (data) => {
        if (!job.signal.aborted) setOutline(data.outline.split('\n').filter(Boolean));
      },
      (e) => {
        if (!job.signal.aborted) report(describe(e));
      }
    );
    return () => job.abort();
  }, [doc.id, path, problem, entry?.state]);
  const found = !!entry;
  useEffect(() => {
    setPage(undefined);
    setImage(undefined);
    select('');
    if (!found || !path || key || packed || problem) return;
    const job = new AbortController();
    let timer: number;
    report('');
    if (body.current) body.current.scrollTop = 0;
    async function load() {
      try {
        const result = await request<Excerpt & { pending?: boolean }>(
          'documents/page',
          { ...doc, path, page, line, offset, view: source ? 'source' : 'text' },
          job.signal
        );
        if (job.signal.aborted) return;
        if (result.pending) timer = window.setTimeout(load, 1200);
        else {
          setPage(result);
          if (path && archive.test(path)) refresh((n) => n + 1);
        }
      } catch (e) {
        if (!job.signal.aborted) {
          report(describe(e));
          if (path && archive.test(path)) refresh((n) => n + 1);
        }
      }
    }
    void load();
    return () => {
      job.abort();
      clearTimeout(timer);
    };
  }, [path, found, page, line, offset, source, doc.id, key, packed, problem]);
  useEffect(() => {
    setImage(undefined);
    if (!current || current.path !== path || current.page !== page || key) return;
    if (!location) positions.set(storageKey, { path, page, line, offset, source, picture });
    if (!current.pictures || source) return;
    const job = new AbortController();
    request<{ data: string }>('documents/page', { ...doc, path, page, picture, view: 'visual' }, job.signal).then(
      (r) => {
        if (!job.signal.aborted) setImage('data:image/jpeg;base64,' + r.data);
      },
      (e) => {
        if (!job.signal.aborted) report(describe(e));
      }
    );
    return () => job.abort();
  }, [current, picture, source, key, storageKey]);
  useEffect(() => {
    function capture() {
      const range = window.getSelection();
      select(
        range && range.rangeCount && body.current?.contains(range.getRangeAt(0).commonAncestorContainer)
          ? range.toString().trim()
          : ''
      );
    }
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, []);
  function openFile(path: string, page = 1, line = 1) {
    expand(undefined);
    choose(path);
    go(page);
    locate(line);
    seek(0);
    toggle(false);
    flip(1);
    report('');
    search('');
    more(0);
  }
  const title = `${path?.slice(-120)} · ${source ? '源码' : current?.label} · 行 ${current?.line}`;
  const excerpt = { session, node, category: '原文选段', title, body: selection };
  const pages = current?.pages ?? entry?.pages ?? 1;
  return (
    <Dialog name="阅读附件" close={close}>
      <div className="document-reader">
        <h2>{doc.name}</h2>
        {error && error !== problem && <p role="alert">{error}</p>}
        {!catalog && !error && <p role="status">正在打开附件…</p>}
        {catalog && (
          <>
            <div className="document-bar">
              {catalog.total > 1 && (
                <>
                  {catalog.total > 50 && (
                    <input
                      type="search"
                      maxLength={200}
                      aria-label="筛选文件名"
                      placeholder="筛选文件名"
                      value={filter}
                      onChange={(e) => {
                        setFilter(e.target.value);
                        setFileStart(0);
                      }}
                    />
                  )}
                  {fileStart > 0 && <button onClick={() => setFileStart(fileStart - 50)}>上一批文件</button>}
                  <select aria-label="选择文件" value={path ?? ''} onChange={(e) => openFile(e.target.value)}>
                    {path && !catalog.entries.some((e) => e.path === path) && <option value={path}>{path}</option>}
                    {catalog.entries.map((file) => (
                      <option value={file.path} key={file.path}>
                        {file.path}
                        {file.state === 'packed' ? ' · 未展开' : ''}
                        {file.problem ? ' · 未解析' : ''}
                      </option>
                    ))}
                  </select>
                  {!catalog.entries.length && <small>没有匹配的文件名</small>}
                  {catalog.next !== undefined && (
                    <button onClick={() => setFileStart(catalog.next!)}>下一批文件</button>
                  )}
                </>
              )}
              <input
                type="search"
                maxLength={200}
                aria-label="查找正文"
                placeholder="查找正文"
                value={query}
                onChange={(e) => {
                  search(e.target.value);
                  more(0);
                }}
              />
              <button onClick={() => void download(doc).catch((e) => report(describe(e)))}>下载原件</button>
              {transfer && !saved && (
                <button
                  onClick={() => {
                    transfer('collect', { ...documentMaterial(doc), session, node });
                    close();
                  }}
                >
                  收藏附件
                </button>
              )}
            </div>
            {!!catalog.pending && (
              <small role="status">正在整理 {catalog.pending} 个文件 · 已完成的内容可直接阅读</small>
            )}
            {!!catalog.failed && <small>{catalog.failed} 个文件未解析，原件仍可下载</small>}
            {!!catalog.warnings.length && (
              <details>
                <summary>导入提示 · {catalog.warnings.length}</summary>
                {catalog.warnings.map((w) => (
                  <p key={w}>{w}</p>
                ))}
              </details>
            )}
            {key ? (
              <div className="document-body">
                {!hits ? (
                  !error && <small>正在查找…</small>
                ) : (
                  <>
                    {hits.incomplete && <p>部分文件正在解析、未展开或无法读取，结果仅覆盖已索引内容。</p>}
                    {!hits.hits.length && <p>已索引内容中没有找到匹配项。</p>}
                    {hits.hits.map((h, i) => (
                      <button className="document-hit" key={i} onClick={() => openFile(h.path, h.page, h.line)}>
                        <strong>
                          {h.path} · 第 {h.page} 页 · 行 {h.line}
                        </strong>
                        {h.excerpt}
                      </button>
                    ))}
                    {!!start && <button onClick={() => more(Math.max(0, start - 10))}>上一批</button>}
                    {hits.next !== undefined && <button onClick={() => more(hits.next!)}>下一批</button>}
                  </>
                )}
              </div>
            ) : (
              entry && (
                <>
                  <div className="document-bar">
                    {!!outline.length && (
                      <select
                        aria-label="章节"
                        value=""
                        onChange={(e) => {
                          const title = e.target.value;
                          const target = /^(\d+) · /.exec(title);
                          if (target) openFile(entry.path, Number(target[1]));
                          else {
                            search(title);
                            more(0);
                          }
                        }}
                      >
                        <option value="" disabled>
                          章节
                        </option>
                        {outline.map((title, i) => (
                          <option key={i} value={title}>
                            {title}
                          </option>
                        ))}
                      </select>
                    )}
                    {pages > 1 && (
                      <>
                        <button disabled={page === 1} onClick={() => openFile(entry.path, page - 1)}>
                          上一页
                        </button>
                        <select
                          value={page}
                          aria-label="选择页面"
                          onChange={(e) => openFile(entry.path, Number(e.target.value))}
                        >
                          {Array.from({ length: pages }, (_, i) => (
                            <option key={i} value={i + 1}>
                              {i + 1} / {pages}
                            </option>
                          ))}
                        </select>
                        <button disabled={page >= pages} onClick={() => openFile(entry.path, page + 1)}>
                          下一页
                        </button>
                      </>
                    )}
                    <span>{current?.label}</span>
                    {line > 1 && <button onClick={() => openFile(entry.path, page)}>从头阅读</button>}
                    {current?.source && (
                      <button
                        onClick={() => {
                          toggle(!source);
                          seek(0);
                          locate(1);
                        }}
                      >
                        {source ? '查看正文' : '查看源码'}
                      </button>
                    )}
                    {offset > 0 && <button onClick={() => seek(Math.max(0, offset - 64000))}>上一段</button>}
                    {current?.next !== undefined && <button onClick={() => seek(current.next!)}>下一段</button>}
                    {current && current.pictures > 1 && !source && (
                      <select value={picture} aria-label="选择插图" onChange={(e) => flip(Number(e.target.value))}>
                        {Array.from({ length: current.pictures }, (_, i) => (
                          <option key={i} value={i + 1}>
                            图 {i + 1}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="document-body" ref={body} tabIndex={0}>
                    {problem && <p role="alert">{problem}</p>}
                    {locked && (
                      <form
                        key={path}
                        className="document-bar"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const form = e.currentTarget;
                          const password = new FormData(form).get('password');
                          form.reset();
                          report('');
                          void request('documents/unlock', { ...doc, path, password }).then(
                            () => refresh((n) => n + 1),
                            (e) => report(describe(e))
                          );
                        }}
                      >
                        <input
                          required
                          maxLength={512}
                          name="password"
                          autoComplete="off"
                          type="password"
                          placeholder="解压密码"
                          aria-label="解压密码"
                        />
                        <button type="submit">解锁</button>
                      </form>
                    )}
                    {packed ? (
                      <button className="pill" onClick={() => expand(entry.path)}>
                        展开此压缩包
                      </button>
                    ) : (
                      !current && !error && !problem && <p role="status">正在准备本页…</p>
                    )}
                    {current?.text && (
                      <pre>
                        {line > 1 && !offset ? (
                          <>
                            <mark>{current.text.split('\n', 1)[0]}</mark>
                            {current.text.slice(current.text.split('\n', 1)[0].length)}
                          </>
                        ) : (
                          current.text
                        )}
                      </pre>
                    )}
                    {image && <img src={image} alt={`图 ${picture}`} />}
                    {!source && !image && !!current?.pictures && !error && <p role="status">正在打开图片…</p>}
                    {current && !current.text && !current.pictures && <p>本页没有可展示的内容。</p>}
                  </div>
                  {transfer && (
                    <div className="document-bar" onMouseDown={(e) => e.preventDefault()}>
                      {selection ? (
                        <>
                          <button
                            onClick={() => {
                              transfer('quote', excerpt);
                              close();
                            }}
                          >
                            引用选段
                          </button>
                          {explore && (
                            <button
                              onClick={() => {
                                explore(`${title}\n${selection}`);
                                close();
                              }}
                            >
                              追问选段
                            </button>
                          )}
                          {relay && node && (
                            <button
                              onClick={() => {
                                relay(node, title + '\n' + selection);
                                close();
                              }}
                            >
                              选段接力
                            </button>
                          )}
                          <button
                            onClick={() => {
                              transfer('collect', excerpt);
                              close();
                            }}
                          >
                            收藏选段
                          </button>
                          <button
                            onClick={() => {
                              transfer('note', excerpt);
                              close();
                            }}
                          >
                            写入笔记
                          </button>
                        </>
                      ) : (
                        <small>选中文字后可引用或收藏</small>
                      )}
                    </div>
                  )}
                </>
              )
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
