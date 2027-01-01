import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, GripVertical, X, BookMarked } from 'lucide-react';
import { imageSrc } from '@shared/media/images.ts';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Page } from '@shared/chat/events.ts';
import type { Part } from '@shared/chat/messages.ts';
import { describe, request } from '../api/index.ts';
import { RemotePictures } from '../reading/Pictures.tsx';
import { Answer } from '../reading/Answer.tsx';
import { CopyButton } from '../reading/CopyButton.tsx';
import { RegisterContext } from '../reading/Clip.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import type { SearchGroup } from '../reading/searchGroups.ts';
import type { Place } from './Desktop.tsx';

export type Material = {
  file?: File;
  original?: { id: string; name: string; document?: import('@shared/documents.ts').DocumentHandle };
  sources?: { session: string; node?: string }[];
  title: string;
  body: string;
  session?: string;
  node?: string;
  created?: number;
  category?: string;
  view?: string;
};
type Relay = Material & { id: string; revision: number; node: string; session: string; created: number };
export type Intent = 'quote' | 'collect' | 'note' | 'compare';
export type Transfer = (kind: Intent, value: Material) => void;
type QuoteTarget = { key: string; position: string; label: string; insert: (value: Material) => void };
export const QuoteTargets = createContext<QuoteTarget[]>([]);
export const TransferContext = createContext<Transfer | null>(null);
export const mime = 'application/x-moji-material';
let draggedDocument: { token: string; item: Material } | undefined;
export function drag(e: DragEvent, item: Material) {
  e.stopPropagation();
  if (item.original?.document) {
    const token = crypto.randomUUID();
    draggedDocument = { token, item };
    e.dataTransfer.setData(mime, JSON.stringify({ token }));
    window.addEventListener(
      'dragend',
      () => {
        draggedDocument = undefined;
      },
      { once: true }
    );
  } else e.dataTransfer.setData(mime, JSON.stringify(item));
  e.dataTransfer.effectAllowed = 'copy';
}
export function receive(e: DragEvent) {
  e.preventDefault();
  e.stopPropagation();
  const item = JSON.parse(e.dataTransfer.getData(mime));
  if (draggedDocument && item?.token === draggedDocument.token) return draggedDocument.item;
  if (item?.original?.document || item?.token) throw new Error('请在当前页面引用附件。');
  if (item?.sources !== undefined && !Array.isArray(item.sources)) throw new Error('来源格式无效。');
  if (typeof item?.title !== 'string' || typeof item.body !== 'string' || !item.body.trim())
    throw new Error('无法读取拖入的内容。');
  return item as Material;
}
function QuoteDestination({ targets, value }: { targets: QuoteTarget[]; value: Material }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!;
    const panel = menu.current!;
    function place() {
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom;
      const above = below < Math.min(300, panel.scrollHeight + 20) && rect.top > below;
      const room = above ? rect.top : below;
      panel.style.maxHeight = `${Math.min(300, room - 18)}px`;
      panel.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 12))}px`;
      panel.style.top = above ? 'auto' : `${rect.bottom + 6}px`;
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 6}px` : 'auto';
    }
    place();
    panel.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, targets.length]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="quote-destination"
        popoverTarget={id}
        aria-label="引用到其他对话"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        引用到
        <ChevronDown />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        className="quote-destinations"
        role="menu"
        aria-label="引用到其他对话"
        onToggle={(e) => setOpen(e.currentTarget.matches(':popover-open'))}
        onBlur={(e) => {
          const next = e.relatedTarget;
          if (next && !e.currentTarget.contains(next) && next !== trigger.current) e.currentTarget.hidePopover();
        }}
        onKeyDown={(e) => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          const items = Array.from(e.currentTarget.querySelectorAll('button'));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : index + (e.key === 'ArrowDown' ? 1 : -1);
          items[(next + items.length) % items.length].focus();
        }}
      >
        {open &&
          targets.map((target) => (
            <button
              type="button"
              key={target.key}
              role="menuitem"
              tabIndex={-1}
              title={target.label}
              onClick={() => {
                menu.current?.hidePopover();
                trigger.current?.focus({ preventScroll: true });
                target.insert(value);
              }}
            >
              <small>{target.position}</small>
              <span>{target.label}</span>
            </button>
          ))}
      </div>
    </>
  );
}

export function MaterialTools({
  value,
  saved = false,
  allowNote = true,
  allowQuote = true,
}: {
  value: Material;
  saved?: boolean;
  allowNote?: boolean;
  allowQuote?: boolean;
}) {
  const use = useContext(TransferContext);
  const targets = useContext(QuoteTargets);
  if (!use) return null;
  return (
    <div className="material-tools">
      <button draggable title="拖到输入框或笔记" aria-label="拖动内容" onDragStart={(e) => drag(e, value)}>
        <GripVertical />
      </button>
      {allowQuote && (
        <button onClick={() => use('quote', value)}>{value.original?.document ? '引用附件' : '引用'}</button>
      )}
      {targets.length > 0 && <QuoteDestination targets={targets} value={value} />}
      <button onClick={() => use('compare', value)}>对照</button>
      {!saved && <button onClick={() => use('collect', value)}>收藏</button>}
      {allowNote && <button onClick={() => use('note', value)}>写入笔记</button>}
    </div>
  );
}
export function ObjectGrip({ value, explore }: { value: Material; explore: (body: string) => void }) {
  const [open, show] = useState(false);
  const [identity] = useState(() => crypto.randomUUID());
  const transfer = useContext(TransferContext);
  const targets = useContext(QuoteTargets);
  return (
    <>
      <button
        type="button"
        className="clip-action"
        title={`${value.title} · 引用、收藏或追问`}
        aria-label={`使用内容：${value.title}`}
        draggable
        onDragStart={(e) => drag(e, value)}
        onClick={() => show(true)}
      >
        <BookMarked />
      </button>
      {open &&
        transfer &&
        createPortal(
          <Dialog name={value.title} close={() => show(false)}>
            <h2>{value.title}</h2>
            <QuoteTargets.Provider
              value={targets.map((t) => ({
                ...t,
                insert: (v: Material) => {
                  t.insert(v);
                  show(false);
                },
              }))}
            >
              <TransferContext.Provider
                value={(kind, item) => {
                  transfer(kind, item);
                  show(false);
                }}
              >
                <MaterialTools value={value} />
              </TransferContext.Provider>
            </QuoteTargets.Provider>
            <button
              className="pill"
              onClick={() => {
                show(false);
                explore(value.body);
              }}
            >
              浮窗追问
            </button>
            <RichText identity={identity} value={value.body} preference={value.view} />
          </Dialog>,
          document.body
        )}
    </>
  );
}

export function RichText({ value, identity, preference }: { value: string; identity: string; preference?: string }) {
  return (
    <RegisterContext.Provider value={null}>
      <Answer identity={identity} part={{ type: 'assistant', text: value }} live={false} preference={preference} />
    </RegisterContext.Provider>
  );
}
export function asMaterial(session: string, part: Exclude<Part, { type: 'export' }>): Material {
  const origin = { session, node: part.messageId, created: part.createdAt };
  if (part.type === 'sources')
    return {
      ...origin,
      category: '网页',
      title: part.query || '搜索来源',
      body: [
        ...part.items.map((s) => `### ${s.title}\n\n<${s.url}>\n\n${s.snippet ? `摘要：${s.snippet}` : ''}`),
        ...(part.images ?? []).map((image) => {
          const photo =
            '![' +
            image.alt.replace(/[\[\]]/g, '') +
            '](' +
            image.src.replaceAll('(', '%28').replaceAll(')', '%29') +
            ')';
          return image.source ? photo + '\n\n来源：<' + image.source + '>' : photo;
        }),
      ].join('\n\n'),
    };
  if (part.type === 'image')
    return { ...origin, category: '图片', title: part.alt, body: `![${part.alt}](${part.src})` };
  const body =
    part.type === 'user'
      ? [part.text, ...part.images.map((id) => `![图片](${imageSrc(id)})`)].join('\n\n')
      : part.text;
  return {
    ...origin,
    category: '摘录',
    body,
    title:
      body
        .replace(/^[#*\s]+/, '')
        .split('\n')[0]
        .slice(0, 40) || '摘录',
  };
}

type RangeChoice = { node: string; selection: string; instruction: string };
function useRelayRecords(id: string | undefined, visible: boolean) {
  const [records, setRecords] = useState<Relay[]>([]);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const channel = useRef<BroadcastChannel | null>(null);
  const generation = useRef(0);
  function changed() {
    generation.current++;
    refresh((n) => n + 1);
    channel.current?.postMessage('update');
  }
  useEffect(() => {
    if (!id) return;
    const bus = new BroadcastChannel('moji:relay:' + id);
    channel.current = bus;
    const reload = () => refresh((n) => n + 1);
    bus.onmessage = reload;
    if (visible) window.addEventListener('focus', reload);
    return () => {
      bus.close();
      channel.current = null;
      window.removeEventListener('focus', reload);
    };
  }, [id, visible]);
  useEffect(() => {
    if (!id || !visible) {
      setRecords([]);
      return;
    }
    const job = new AbortController();
    const version = ++generation.current;
    request<Relay[]>('handoff/' + encodeURIComponent(id), undefined, job.signal).then(
      (items) => {
        if (!job.signal.aborted && version === generation.current) setRecords(items);
      },
      (e) => {
        if (!job.signal.aborted) setError(describe(e));
      }
    );
    return () => job.abort();
  }, [id, visible, revision]);
  return { records, setRecords, error, setError, changed, refresh };
}
export function useRelays(id: string | undefined, chat: ChatChoice | undefined, visible: boolean) {
  const { records, setRecords, error, setError, changed, refresh } = useRelayRecords(id, visible);
  const [busy, setBusy] = useState<string>();
  const [show, setShow] = useState<string>();
  const [latest, setLatest] = useState<string>();
  const [editing, setEditing] = useState<Relay>();
  const task = useRef<AbortController | null>(null);
  const [range, choose] = useState<RangeChoice>();
  useEffect(() => () => task.current?.abort(), [id]);
  async function generate(
    node?: string,
    selection = '',
    instruction = '',
    scope = 'all',
    vision = false,
    webpages = true
  ) {
    if (!node || !id || !chat) {
      setError('请在已有对话中选择模型和内容。');
      return false;
    }
    if (task.current) {
      setError('正在整理上一份接力。');
      return false;
    }
    const job = new AbortController();
    task.current = job;
    setBusy(node);
    setError('');
    try {
      const item = await request<Relay>(
        'handoff',
        { node, session: id, chat, selection, instruction, scope, vision, webpages },
        job.signal
      );
      changed();
      setRecords((prev) => [...prev.filter((r) => r.id !== item.id), item]);
      setLatest(item.id);
      setShow(node);
      return true;
    } catch (e) {
      if (!job.signal.aborted) {
        setError(describe(e));
        choose({ node, selection, instruction });
      }
      return false;
    } finally {
      setBusy(undefined);
      task.current = null;
    }
  }
  async function save(item: Relay, remove = false) {
    if (remove && !confirm('删除此接力？已收藏或引用的副本不受影响。')) return;
    try {
      const saved = await request<Relay>(remove ? 'handoff/remove' : 'handoff/edit', item);
      changed();
      setRecords((all) => all.flatMap((r) => (r.id === item.id ? (remove ? [] : [saved]) : [r])));
      setEditing(undefined);
      setError('');
    } catch (e) {
      refresh((n) => n + 1);
      setError(describe(e));
    }
  }
  const original = records.find((r) => r.id === editing?.id);
  const stale = editing && original?.revision !== editing.revision;
  const edit =
    visible &&
    editing &&
    createPortal(
      <Dialog
        name="编辑接力"
        close={() => {
          if ((original?.title === editing.title && original?.body === editing.body) || confirm('放弃对接力的修改？'))
            setEditing(undefined);
        }}
      >
        <h2>编辑接力</h2>
        <input
          className="paper-title"
          aria-label="标题"
          maxLength={120}
          value={editing.title}
          onChange={(e) => setEditing({ ...editing, title: e.target.value })}
        />
        <textarea
          className="paper-body"
          aria-label="正文"
          value={editing.body}
          onChange={(e) => setEditing({ ...editing, body: e.target.value })}
        />
        {error && <p role="alert">{error}</p>}
        {stale && (
          <div role="alert">
            原接力已更新或删除。
            <CopyButton text={editing.body} />
            {original && (
              <button
                onClick={() => {
                  if (confirm('用最新内容替换当前草稿？')) {
                    setEditing(original);
                    setError('');
                  }
                }}
              >
                重新载入
              </button>
            )}
          </div>
        )}
        <button className="pill" disabled={!!stale} onClick={() => void save(editing)}>
          保存
        </button>
      </Dialog>,
      document.body
    );
  const status = (
    <>
      {edit}
      {visible &&
        range &&
        createPortal(
          <Dialog name="接力范围" close={() => choose(undefined)}>
            <h2>接力范围</h2>
            <form
              className="relay-range"
              onSubmit={(e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const scope = String(form.get('scope'));
                void generate(
                  range.node,
                  range.selection,
                  String(form.get('direction')),
                  scope,
                  scope !== 'selection' && form.has('vision'),
                  form.has('webpages')
                );
                choose(undefined);
              }}
            >
              {error && <p role="alert">{error}</p>}
              <select aria-label="整理范围" name="scope" defaultValue={range.selection ? 'selection' : 'turn'}>
                {range.selection && <option value="selection">只整理选段</option>}
                <option value="turn">本轮到此处</option>
                <option value="recent">最近五轮到此处</option>
                <option value="all">从开头到此处</option>
              </select>
              <label>
                <input type="checkbox" name="webpages" /> 包含已读取的网页正文
              </label>
              <label>
                <input type="checkbox" name="vision" /> 向当前模型发送范围内的本地原图（最多 6 张，仅选段时不发送）
              </label>
              <textarea
                className="paper-body"
                name="direction"
                defaultValue={range.instruction}
                placeholder="希望重点整理什么？"
              />
              <button className="pill">生成接力</button>
            </form>
          </Dialog>,
          document.body
        )}
      {error && (
        <p role="alert">
          {error}
          <button onClick={() => setError('')}>关闭</button>
        </p>
      )}
      {busy && (
        <small role="status">
          正在整理接力… <button onClick={() => task.current?.abort()}>取消</button>
        </small>
      )}
    </>
  );
  function row(
    page: Page,
    index: number,
    explore: (place: Place, quote?: string, node?: string) => void,
    group?: SearchGroup
  ) {
    const part = page.parts[index],
      node = group?.messageId ?? part.messageId;
    if (!node || part.type === 'error' || part.type === 'export') return null;
    const source = asMaterial(
      page.id,
      group && part.type === 'sources' ? { ...part, items: group.items, images: group.images, messageId: node } : part
    );
    const anchors = group ? new Set(group.nodes) : new Set([node]);
    const attached = records.filter((r) => anchors.has(r.node) && r.session === page.id);
    const expanded = show && anchors.has(show);
    const last = !!group || page.parts[index + 1]?.messageId !== node || page.parts[index + 1]?.type === 'error';
    return (
      <div className="turn-extras" data-message={node} data-sources={group?.nodes.join(' ')}>
        <div className="turn-tools">
          <button draggable onDragStart={(e) => drag(e, source)} onClick={() => explore('float', source.body)}>
            追问
          </button>
          {part.type !== 'user' && <button onClick={() => explore('right', undefined, node)}>从此处分支</button>}
          <TransferMenu value={source} />
          {last && (
            <button
              className={attached.length ? 'relay-count' : undefined}
              onClick={() => (attached.length ? setShow(expanded ? undefined : node) : void generate(node))}
            >
              {attached.length ? `接力 · ${attached.length}` : '生成接力'}
            </button>
          )}
          {last && (
            <button
              title="选择接力范围和图片"
              disabled={!!busy}
              onClick={() => {
                setError('');
                choose({ node, selection: '', instruction: '' });
              }}
            >
              范围…
            </button>
          )}
        </div>
        {last && !!attached.length && expanded && (
          <div className="relay-list">
            {attached.map((r) => (
              <details key={r.id} open={latest === r.id}>
                <summary draggable onDragStart={(e) => drag(e, { ...r, category: '接力' })}>
                  <GripVertical />
                  {r.title}
                </summary>
                <RemotePictures.Provider value={false}>
                  <RichText identity={`relay-${r.id}-${r.revision}`} value={r.body} />
                </RemotePictures.Provider>
                <div className="turn-tools">
                  <MaterialTools value={{ ...r, category: '接力' }} />
                  <CopyButton text={r.body} />
                  <button onClick={() => setEditing(r)}>编辑</button>
                  <button onClick={() => void save(r, true)}>删除</button>
                </div>
              </details>
            ))}
            <button disabled={!!busy} onClick={() => void generate(node)}>
              ＋ 生成新的接力
            </button>
          </div>
        )}
      </div>
    );
  }
  return { generate, status, row, busy, choose };
}

import { WorkspaceSources, withSourceNotes } from './workspaceSources.ts';

export function TransferMenu({ value }: { value: Material }) {
  const transfer = useContext(TransferContext);
  const notes = useContext(WorkspaceSources).get(value.node ?? '');
  return (
    <details className="transfer-menu">
      <summary>使用内容</summary>
      <MaterialTools value={value} allowQuote={false} />
      {notes && transfer && <button type="button" onClick={() => transfer('collect', {
        ...value, body: withSourceNotes(value.body, notes),
      })}>连同本轮工作区摘录收藏</button>}
    </details>
  );
}

interface QuoteProps {
  disabled: boolean;
  values: Material[];
  hasSelection: boolean;
  remove: (i: number) => void;
  change: (i: number, text: string) => void;
}

export function Quotes({ values, hasSelection, ...actions }: QuoteProps) {
  return (
    <div className="quoted-items">
      {values.map((value, index) => {
        const selected = hasSelection && index === 0;
        return (
          <QuoteRow
            key={selected ? 'selection' : `${index - Number(hasSelection)}:${value.title}`}
            value={value}
            selected={selected}
            index={index}
            {...actions}
          />
        );
      })}
    </div>
  );
}

function QuoteRow({
  value,
  selected,
  index,
  disabled,
  change,
  remove,
}: Omit<QuoteProps, 'values' | 'hasSelection'> & {
  value: Material;
  selected: boolean;
  index: number;
}) {
  const transfer = useContext(TransferContext);
  const [expanded, setExpanded] = useState(selected);
  const toggle = () => setExpanded((open) => !open);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const node = editor.current;
    if (!node || CSS.supports('field-sizing', 'content')) return;
    let width = 0;
    function fit() {
      if (!node) return;
      node.style.height = 'auto';
      node.style.height = node.scrollHeight + 'px';
    }
    const observer = new ResizeObserver(() => {
      if (width === node.clientWidth) return;
      width = node.clientWidth;
      fit();
    });
    observer.observe(node);
    node.addEventListener('input', fit);
    return () => {
      observer.disconnect();
      node.removeEventListener('input', fit);
    };
  }, [expanded]);
  const label = selected ? '选段' : '引用';
  return (
    <div className="quote-chip">
      <span className="quote-mark" aria-hidden="true">
        “
      </span>
      <div className="quote-content">
        {(!selected || !expanded) && (
          <button type="button" className="quote-title" aria-expanded={expanded} onClick={toggle}>
            {selected ? value.body || label : value.original?.document ? `附件 · ${value.title}` : value.title}
          </button>
        )}
        {expanded && (
          <textarea
            ref={editor}
            rows={1}
            disabled={disabled}
            aria-label={`编辑${label}`}
            placeholder={`输入${label}内容`}
            value={value.body}
            onChange={(e) => change(index, e.target.value)}
          />
        )}
      </div>
      {transfer && value.category === '文件' && <button onClick={() => transfer('collect', value)}>收藏</button>}
      <button
        type="button"
        className="quote-toggle"
        aria-label={`${expanded ? '收起' : '展开'}${label}`}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <ChevronDown />
      </button>
      <button type="button" disabled={disabled} aria-label={`移除${label}`} onClick={() => remove(index)}>
        <X />
      </button>
    </div>
  );
}
