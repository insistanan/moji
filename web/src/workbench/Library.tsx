import { z } from 'zod';
import { diffLines } from 'diff';
import { createPortal } from 'react-dom';
import { Dialog } from '../ui/Dialog.tsx';
import { useEffect, useRef, useState, useLayoutEffect, useMemo } from 'react';
import { BookOpen, Files, NotebookPen, Upload } from 'lucide-react';
import type { ChatChoice } from '../../../shared/contracts.ts';
import { request, describe } from '../api.ts';
import { Frame, box, type Box, type Open } from './Desktop.tsx';
import {
  drag,
  MaterialTools,
  mime,
  receive,
  RichText,
  TransferContext,
  type Material,
  type Transfer,
} from './References.tsx';
import { documentHandle } from '../../../shared/documents.ts';
import {
  canUnlock,
  groupVolumes,
  prepareDocument,
  saveDocument,
  dropped,
  type LocalDocument,
  type InputFile,
} from './documents.ts';
import { DocumentButton, documentMaterial, Password, UploadStatus } from './DocumentReader.tsx';
import { importImage, storeOriginal, localCopy } from './files.ts';
import { RemotePictures } from '../reading/Pictures.tsx';
import './library.css';

type Kind = 'asset' | 'note';
type Paper = Material & {
  id?: string;
  kind: Kind;
  tags: string;
  category: string;
  revision?: number;
  sources: { session: string; node?: string }[];
};
type Saved = Paper & { id: string; revision: number; updated: number };
type Tab = Kind | 'editor' | 'compare';
type Panel = Box & {
  tab: Tab;
  value?: Material;
  draft?: Paper;
  dirty?: boolean;
  locked?: boolean;
  previewing?: boolean;
};
const labels = { asset: '素材库', note: '知识库', editor: '编辑', compare: '临时对照' };
function paper(kind: Kind, m?: Material): Paper {
  const sources = m?.session ? [{ session: m.session, node: m.node }] : (m?.sources ?? []);
  return {
    kind,
    title: m?.title.slice(0, 180) ?? '',
    body: m?.body ?? '',
    created: m?.created,
    original: kind === 'asset' ? m?.original : undefined,
    category: kind === 'note' ? '笔记' : (m?.category ?? '摘录'),
    tags: '',
    sources,
  };
}
function combine(old: Paper, value: Material) {
  const sources = [...old.sources];
  for (const src of paper('note', value).sources) {
    if (!sources.some((s) => s.session === src.session && s.node === src.node)) sources.push(src);
  }
  return { ...old, body: [old.body, value.body].filter(Boolean).join('\n\n'), sources };
}

function LibraryList({
  kind,
  revision,
  edit,
  collect,
  report,
}: {
  kind: Kind;
  revision: number;
  edit: (value: Paper) => void;
  collect: (m: Material) => Promise<void>;
  report: (s: string) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Saved[]>();
  const [selected, setSelected] = useState<Saved>();
  const [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const opened = useRef(0);
  useEffect(() => {
    const job = new AbortController();
    const timer = window.setTimeout(
      () => {
        request<{ items: Saved[]; more: boolean }>(
          `library/${kind}?offset=${offset}&q=${encodeURIComponent(query.trim())}`,
          undefined,
          job.signal
        ).then(
          (rows) => {
            if (!job.signal.aborted) {
              setItems(rows.items);
              setMore(rows.more);
              setError('');
            }
          },
          (e) => {
            if (!job.signal.aborted) setError(describe(e));
          }
        );
      },
      query ? 180 : 0
    );
    return () => {
      clearTimeout(timer);
      job.abort();
    };
  }, [kind, query, revision, offset]);
  useEffect(() => {
    opened.current++;
    setSelected(undefined);
  }, [revision, query, offset]);
  async function preview(id: string) {
    try {
      const token = ++opened.current;
      const item = await request<Saved>('paper/' + id);
      if (opened.current === token) setSelected(item);
    } catch (e) {
      setError(describe(e));
    }
  }
  const [upload, setUpload] = useState<LocalDocument>();
  const [unlock, choosePassword] = useState<LocalDocument>();
  const decision = useRef<(ok: boolean) => void>(undefined);
  const [retry, setRetry] = useState<LocalDocument>();
  const busy = useRef(false);
  async function ingest(files: InputFile[] | Promise<InputFile[]>, resume?: LocalDocument) {
    if (busy.current || (retry && !resume)) return report('请先完成或取消当前导入。');
    busy.current = true;
    try {
      const items = resume ? [resume] : groupVolumes(await files);
      for (const file of items) {
        if (file instanceof File && /^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
          await collect(await importImage(file));
          continue;
        }
        const local = 'snapshot' in file ? file : await prepareDocument(file);
        if (!local.saved && canUnlock(local)) {
          const confirmed = await new Promise<boolean>((resolve) => {
            decision.current = resolve;
            choosePassword(local);
          });
          if (!confirmed) return;
        }
        setRetry(undefined);
        setUpload(local);
        try {
          await collect(documentMaterial(await saveDocument(local)));
        } catch (e) {
          setRetry(local);
          throw e;
        } finally {
          setUpload(undefined);
        }
      }
    } catch (e) {
      report(describe(e));
    } finally {
      busy.current = false;
    }
  }
  return (
    <section
      className="shelf-list"
      onDragOver={(e) => {
        if (kind === 'asset' && (e.dataTransfer.types.includes(mime) || e.dataTransfer.types.includes('Files')))
          e.preventDefault();
      }}
      onDrop={(e) => {
        if (kind !== 'asset') return;
        e.preventDefault();
        if (e.dataTransfer.types.includes(mime)) void collect(receive(e)).catch((e) => report(describe(e)));
        else void ingest(dropped(e.dataTransfer));
      }}
    >
      <div className="paper-commands">
        <input
          type="search"
          name="library-search"
          aria-label="搜索标题、正文和标签"
          placeholder="搜索标题、正文和标签"
          maxLength={300}
          value={query}
          onChange={(e) => {
            setSelected(undefined);
            setOffset(0);
            setQuery(e.target.value);
          }}
        />
        {kind === 'asset' && (
          <>
            <input
              ref={picker}
              hidden
              multiple
              type="file"
              title="支持图片、文档、压缩包和分卷"
              onChange={(e) => {
                void ingest(Array.from(e.target.files ?? []));
                e.currentTarget.value = '';
              }}
            />
            <button onClick={() => picker.current?.click()}>
              <Upload />
              导入
            </button>
          </>
        )}
        <button onClick={() => edit(paper(kind))}>＋ {kind === 'note' ? '写笔记' : '新摘录'}</button>
      </div>
      {upload && <UploadStatus doc={upload} />}
      {retry && (
        <div className="document-bar">
          <span>{retry.plan.name}</span>
          <button onClick={() => void ingest([], retry)}>继续导入</button>
          <button onClick={() => setRetry(undefined)}>取消</button>
        </div>
      )}
      {unlock &&
        createPortal(
          <Dialog
            name="导入压缩包"
            close={() => {
              choosePassword(undefined);
              decision.current?.(false);
            }}
          >
            <h2>导入压缩包</h2>
            <p>{unlock.plan.name}</p>
            <Password doc={unlock} />
            <button
              className="pill"
              onClick={() => {
                choosePassword(undefined);
                decision.current?.(true);
              }}
            >
              导入
            </button>
          </Dialog>,
          document.body
        )}
      {error && <p role="alert">{error}</p>}
      {selected ? (
        <>
          <div className="paper-commands">
            <button onClick={() => setSelected(undefined)}> ← 返回</button>
            <button onClick={() => edit(selected)}>编辑与版本</button>
          </div>
          <h2 draggable onDragStart={(e) => drag(e, selected)}>
            {selected.title}
          </h2>
          <small className="paper-meta">
            {selected.category} · {new Date(selected.created!).toLocaleString()}　{selected.tags}
          </small>
          {selected.original?.document ? (
            <DocumentButton doc={selected.original.document} saved />
          ) : (
            selected.original && (
              <a download={selected.original.name} href={'/api/originals/' + selected.original.id}>
                下载原文件 · {selected.original.name}
              </a>
            )
          )}
          <MaterialTools value={selected} saved />
          <RichText identity={selected.id + '-' + selected.revision} value={selected.body} />
        </>
      ) : items ? (
        <>
          {items.map((item) => (
            <button key={item.id} className="paper-entry" onClick={() => void preview(item.id)}>
              <small>
                {item.category} · {new Date(item.updated).toLocaleDateString()}　{item.tags}
              </small>
              <strong>{item.title}</strong>
              <span>{item.body}</span>
            </button>
          ))}
          {(more || offset > 0) && (
            <div className="paper-commands">
              <button disabled={!offset} onClick={() => setOffset(offset - 40)}>
                上一页
              </button>
              <span>第 {1 + offset / 40} 页</span>
              <button disabled={!more} onClick={() => setOffset(offset + 40)}>
                下一页
              </button>
            </div>
          )}
          {!items.length && (
            <p className="shelf-empty">
              {query ? '没有匹配的内容' : kind === 'note' ? '从一句自己的理解开始。' : '收藏的内容会放在这里。'}
            </p>
          )}
        </>
      ) : (
        <small>正在打开…</small>
      )}
    </section>
  );
}

const draftKey = 'moji:writing:1';
const material = z.object({
  title: z.string(),
  body: z.string(),
  category: z.string().optional(),
  original: z.object({ id: z.uuid(), name: z.string(), document: documentHandle.optional() }).optional(),
  session: z.string().optional(),
  node: z.string().optional(),
  created: z.number().optional(),
  sources: z.array(z.object({ session: z.string(), node: z.string().optional() })).optional(),
});
const desk = z.object({
  drafts: z.array(
    material.extend({
      kind: z.enum(['note', 'asset']),
      tags: z.string(),
      category: z.string(),
      id: z.uuid().optional(),
      revision: z.number().optional(),
      sources: material.shape.sources.unwrap(),
    })
  ),
});
function recover() {
  try {
    const raw = localStorage.getItem(draftKey);
    const data = raw === null ? { drafts: [] } : desk.parse(JSON.parse(raw));
    const windows: Panel[] = data.drafts.map((draft, i) => ({ ...box('rest', i), tab: 'editor', draft, dirty: true }));
    return { windows, raw, error: '' };
  } catch (e) {
    return {
      windows: [] as Panel[],
      raw: null,
      error: '无法恢复草稿，已暂停自动保存：' + describe(e),
    };
  }
}
function Changes({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => diffLines(before, after, { timeout: 150 }), [before, after]);
  return (
    <details className="paper-changes" open>
      <summary>查看文字变化</summary>
      {lines ? (
        lines.map((line, i) =>
          line.added ? (
            <ins key={i}>{line.value}</ins>
          ) : line.removed ? (
            <del key={i}>{line.value}</del>
          ) : (
            <span key={i}>{line.value}</span>
          )
        )
      ) : (
        <>
          <small>改动较多，显示完整原文</small>
          <p>{before}</p>
        </>
      )}
    </details>
  );
}
function PaperEditor({
  panel,
  patch,
  refresh,
  onRemove,
  chat,
  open,
  report,
}: {
  panel: Panel;
  patch: (p: Partial<Panel>) => void;
  refresh: () => void;
  onRemove: () => void;
  chat?: ChatChoice;
  open: Open;
  report: (s: string) => void;
}) {
  const draft = panel.draft!;
  const dirty = panel.dirty;
  const [saving, setSaving] = useState(false);
  const [editMode, setEditMode] = useState(true);
  const [proposal, setProposal] = useState<Paper>();
  const [versions, setVersions] = useState<{ revision: number; updated: number }[]>();
  const [pending, setPending] = useState(false);
  const task = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    patch({ locked: saving || pending, previewing: !!proposal });
  }, [saving, pending, proposal]);
  useEffect(() => () => task.current?.abort(), []);
  function change(value: Partial<Paper>) {
    patch({ draft: { ...draft, ...value }, dirty: true });
  }
  async function save(copy = false) {
    if (saving) return;
    setSaving(true);
    try {
      const updated = await request<Saved>(
        'paper',
        copy ? { ...draft, id: undefined, revision: undefined, created: undefined } : draft
      );
      patch({ draft: updated, dirty: false });
      setVersions(undefined);
      refresh();
      report('已保存');
    } catch (e) {
      report(describe(e));
    } finally {
      setSaving(false);
    }
  }
  async function remove() {
    if (!draft.id || !confirm('删除这份内容及其历史版本？其他已保存的副本不受影响。')) return;
    setSaving(true);
    try {
      await request('paper/remove', { id: draft.id, revision: draft.revision });
      refresh();
      onRemove();
    } catch (e) {
      report(describe(e));
    } finally {
      setSaving(false);
    }
  }
  async function historyOf(version?: number) {
    setPending(true);
    try {
      if (version) {
        const old = await request<Paper>(`versions/${draft.id}?revision=${version}`);
        setProposal({ ...old, revision: draft.revision });
      } else setVersions(await request<{ revision: number; updated: number }[]>(`versions/${draft.id}`));
    } catch (e) {
      report(describe(e));
    } finally {
      setPending(false);
    }
  }
  async function refine() {
    if (!chat) return report('请先配置对话模型。');
    const instruction = prompt('希望怎样整理？', '整理行文，保留原意、个人观点和图片引用。');
    if (!instruction) return;
    const controller = new AbortController();
    task.current = controller;
    setPending(true);
    try {
      const result = await request<{ body: string }>(
        'organize',
        { instruction, text: draft.body, chat },
        controller.signal
      );
      setProposal({ ...draft, body: result.body });
    } catch (e) {
      if (!controller.signal.aborted) report(describe(e));
    } finally {
      task.current = null;
      setPending(false);
    }
  }
  return (
    <div
      className="paper-editor"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(mime)) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes(mime)) return;
        const value = receive(e);
        if (saving || pending || proposal) return report('请先完成当前编辑。');
        if (
          (draft.id && draft.id === (value as Paper).id) ||
          (draft.title === value.title && draft.body === value.body)
        )
          return report('不能把内容追加到自身。');
        change(combine(draft, value));
      }}
    >
      <fieldset disabled={pending || saving || !!proposal}>
        <div className="paper-commands">
          <button onClick={() => setEditMode(!editMode)}>{editMode ? '预览' : '编辑'}</button>
          <button disabled={!draft.body} onClick={refine}>
            AI 整理
          </button>
          {draft.id && <button onClick={() => void historyOf()}>历史版本</button>}
          <button disabled={!draft.body.trim()} onClick={() => void save()}>
            {saving ? '保存中…' : dirty ? '保存修改' : '保存'}
          </button>
          {draft.id && (
            <>
              <button onClick={() => void save(true)}>另存副本</button>
              <button onClick={remove}>删除</button>
            </>
          )}
        </div>
        {editMode ? (
          <>
            <input
              className="paper-title"
              value={draft.title}
              placeholder="标题（可留空）"
              maxLength={180}
              onChange={(e) => change({ title: e.target.value })}
            />
            <input
              className="paper-tags"
              placeholder="标签，用空格分隔"
              value={draft.tags}
              maxLength={512}
              onChange={(e) => change({ tags: e.target.value })}
            />
            <textarea
              className="paper-body"
              placeholder="写下自己的理解，或拖入一份资料…"
              value={draft.body}
              onChange={(e) => change({ body: e.target.value })}
            />
          </>
        ) : (
          <>
            <h2>{draft.title}</h2>
            <RichText identity={`paper-${draft.id ?? panel.key}`} value={draft.body} />
          </>
        )}
        {draft.body && <MaterialTools value={draft} saved allowNote={draft.kind !== 'note'} />}
        {!!draft.sources.length && (
          <div className="paper-commands">
            来源{' '}
            {draft.sources.map((s, i) => (
              <button key={i} onClick={() => open(s.session, 'center', s.node)}>
                查看原对话 {i + 1}
              </button>
            ))}
          </div>
        )}
      </fieldset>
      {pending && (
        <small>
          正在整理… <button onClick={() => task.current?.abort()}>取消</button>
        </small>
      )}
      {versions && !proposal && !pending && !saving && (
        <div className="paper-commands">
          {!versions.length && <small>暂无历史版本</small>}
          {versions.map((v) => (
            <button key={v.revision} onClick={() => void historyOf(v.revision)}>
              第 {v.revision} 版 · {new Date(v.updated).toLocaleString()}
            </button>
          ))}
          <button onClick={() => setVersions(undefined)}>收起</button>
        </div>
      )}
      {proposal && (
        <section className="proposal">
          <small>修改预览 · 尚未替换</small>
          <h2>{proposal.title}</h2>
          <Changes before={draft.body} after={proposal.body} />
          <RichText identity={'revision-preview-' + panel.key} value={proposal.body} />
          <div className="paper-commands">
            <button onClick={() => setProposal(undefined)}>保留原文</button>
            <button
              onClick={() => {
                change(proposal);
                setProposal(undefined);
                setVersions(undefined);
              }}
            >
              采用此版
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
export function useLibrary({ open, quote, chat }: { open: Open; quote: (m: Material) => void; chat?: ChatChoice }) {
  const [initial] = useState(recover);
  const [windows, setWindows] = useState<Panel[]>(initial.windows);
  const [revision, refresh] = useState(0);
  const [toast, report] = useState('');
  const [destination, setDestination] = useState<Material>();
  const [error, setError] = useState(initial.error);
  const previous = useRef(initial.raw);
  const first = useRef(true);
  useLayoutEffect(() => {
    if (initial.error) return;
    if (first.current) {
      first.current = false;
      return;
    }
    const drafts = windows.flatMap((w) => (w.dirty && w.draft ? [w.draft] : []));
    try {
      const next = drafts.length ? JSON.stringify({ drafts }) : null;
      if (next === previous.current) {
        setError('');
        return;
      }
      if (localStorage.getItem(draftKey) !== previous.current)
        throw new Error('另一标签页已修改草稿，请先另存当前内容。');
      if (next === null) localStorage.removeItem(draftKey);
      else localStorage.setItem(draftKey, next);
      previous.current = next;
      setError('');
    } catch (e) {
      setError('草稿未自动保存：' + describe(e));
    }
  }, [windows]);
  useEffect(() => {
    if (!error && !windows.some((w) => w.previewing || w.locked)) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [error, windows]);
  function update(key: string, patch: Partial<Panel>) {
    setWindows((all) => all.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => report(''), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  function show(tab: Exclude<Tab, 'editor'>, value?: Material) {
    const next: Panel = {
      ...box(tab === 'compare' ? 'float' : 'right', windows.length),
      tab,
      value,
      width: 480,
      height: 620,
    };
    setWindows((all) => {
      const existing = tab !== 'compare' && all.find((w) => w.tab === tab);
      const rest = all.map((w) => (w.place === 'right' && tab !== 'compare' ? { ...w, place: 'rest' as const } : w));
      if (existing)
        return rest.map((w) =>
          w.key === existing.key
            ? { ...w, order: Date.now(), place: existing.place === 'rest' ? 'right' : existing.place }
            : w
        );
      return [...rest, next];
    });
  }

  function edit(draft: Paper, dirty = false) {
    const existing = draft.id && windows.find((w) => w.draft?.id === draft.id);
    if (existing) return showAsFloat(existing);
    const next: Panel = { ...box('float', windows.length), width: 530, height: 660, tab: 'editor', draft, dirty };
    setWindows((all) => [...all, next]);
  }
  async function collect(m: Material) {
    let value: Material;
    try {
      value = m.original?.document ? m : await localCopy(m);
    } catch (error) {
      throw new Error('未收藏，图片下载失败。可重新收藏并选择只保留链接。' + describe(error));
    }
    const original = m.file instanceof File ? await storeOriginal(m.file) : m.original;
    await request('paper', paper('asset', { ...value, original }));
    refresh((n) => n + 1);
    report('已保存到素材库');
  }

  const notes = windows.filter((w) => w.draft?.kind === 'note');
  function append(value: Material, target?: Panel) {
    if (!target?.draft) return edit(paper('note', value), true);
    if (target.locked || target.previewing) return report('请先完成这份笔记的编辑。');
    if (target.draft.id && target.draft.id === (value as Paper).id) return report('不能把笔记追加到自身。');
    update(target.key, { draft: combine(target.draft, value), dirty: true, place: 'float', order: Date.now() });
  }
  const transfer: Transfer = (kind, value) => {
    if (kind === 'collect') void collect(value).catch((e) => report(describe(e)));
    else if (kind === 'note') notes.length ? setDestination(value) : append(value);
    else if (kind === 'compare') show('compare', value);
    else {
      quote(value);
      if (matchMedia('(max-width: 900px)').matches) park();
      report('已放入中央对话的输入框');
    }
  };
  const extras = (
    <>
      <button onClick={() => show('asset')}>
        <Files />
        素材
      </button>
      <button onClick={() => show('note')}>
        <BookOpen />
        知识
      </button>
    </>
  );
  const panels = (
    <RemotePictures.Provider value={false}>
      <TransferContext.Provider value={transfer}>
        {error && (
          <p role="alert" className="storage-error">
            {error}
          </p>
        )}
        {destination &&
          createPortal(
            <Dialog name="写入笔记" close={() => setDestination(undefined)}>
              <h2>写入笔记</h2>
              <div className="note-targets">
                <button
                  onClick={() => {
                    append(destination);
                    setDestination(undefined);
                  }}
                >
                  ＋ 新笔记
                </button>
                {notes.map((w) => (
                  <button
                    key={w.key}
                    disabled={w.locked || w.previewing || (!!w.draft?.id && w.draft.id === (destination as Paper).id)}
                    onClick={() => {
                      append(destination, w);
                      setDestination(undefined);
                    }}
                  >
                    {w.draft?.title || w.draft?.body.slice(0, 42) || '未命名笔记'}
                  </button>
                ))}
              </div>
            </Dialog>,
            document.body
          )}
        {windows.map((w) => (
          <Frame
            key={w.key}
            pane={w}
            availableCenter={false}
            move={(key, patch) =>
              setWindows((all) =>
                all.map((p) => {
                  if (p.key === key) return { ...p, ...patch, order: Date.now() };
                  if ((patch.place === 'right' || patch.place === 'left') && p.place === patch.place)
                    return { ...p, place: 'rest' };
                  return p;
                })
              )
            }
            title={
              <span className="paper-heading">
                {w.tab === 'editor'
                  ? `${w.draft?.title || (w.draft?.kind === 'note' ? '笔记' : '素材')}${w.dirty ? ' · 未保存' : ''}`
                  : labels[w.tab]}
              </span>
            }
            close={() => {
              if (w.locked) return report('请先完成当前操作。');
              if ((w.dirty || w.previewing) && !confirm('放弃未保存的内容？也可以使用收起保留草稿。')) return;
              setWindows((all) => all.filter((p) => p.key !== w.key));
            }}
          >
            <div className="paper-panel">
              {w.tab === 'asset' || w.tab === 'note' ? (
                <LibraryList kind={w.tab} revision={revision} edit={edit} collect={collect} report={report} />
              ) : w.tab === 'editor' ? (
                <PaperEditor
                  panel={w}
                  patch={(p) => update(w.key, p)}
                  refresh={() => refresh((n) => n + 1)}
                  onRemove={() => {
                    setWindows((all) => all.filter((p) => p.key !== w.key));
                    show(w.draft!.kind);
                  }}
                  chat={chat}
                  open={(id, place, node) => {
                    if (matchMedia('(max-width: 900px)').matches) park();
                    open(id, place, node);
                  }}
                  report={report}
                />
              ) : (
                w.value && (
                  <>
                    <MaterialTools value={w.value} />
                    <RichText identity={w.key} value={w.value.body} />
                  </>
                )
              )}
            </div>
          </Frame>
        ))}
        {windows.some((w) => w.place === 'rest') && (
          <details className="paper-tray">
            <summary>暂存窗口</summary>
            {windows
              .filter((w) => w.place === 'rest')
              .map((w) => (
                <button
                  key={w.key}
                  onClick={(e) => {
                    e.currentTarget.closest('details')!.open = false;
                    showAsFloat(w);
                  }}
                >
                  {w.tab === 'editor' && <NotebookPen />}
                  {w.draft?.title || w.draft?.body.slice(0, 24) || w.value?.title || labels[w.tab]}
                </button>
              ))}
          </details>
        )}
        {toast && (
          <button className="paper-toast" role="status" onClick={() => report('')}>
            {toast}
          </button>
        )}
      </TransferContext.Provider>
    </RemotePictures.Provider>
  );
  function showAsFloat(w: Panel) {
    setWindows((all) => all.map((p) => (p.key === w.key ? { ...p, place: 'float', order: Date.now() } : p)));
  }
  function park() {
    setWindows((all) => all.map((w) => ({ ...w, place: 'rest' })));
  }
  return { extras, panels, transfer, park };
}
