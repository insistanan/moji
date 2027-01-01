import { z } from 'zod';
import { createPortal } from 'react-dom';
import { Dialog } from '../ui/Dialog.tsx';
import { useEffect, useRef, useState, useLayoutEffect } from 'react';
import { BookOpen, Bookmark, NotebookPen } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import { request, describe } from '../api/index.ts';
import { Frame, box, type Open } from './Desktop.tsx';
import { MaterialTools, RichText, TransferContext, type Material, type Transfer } from './References.tsx';
import { documentHandle } from '@shared/documents.ts';
import { storeOriginal, localCopy } from './files.ts';
import { RemotePictures } from '../reading/Pictures.tsx';
import { type Tab, type Panel, type Paper, paper, combine } from './paper.ts';
import { PaperEditor } from './PaperEditor.tsx';
import { LibraryList } from './LibraryList.tsx';

import './library.css';

const labels = { asset: '收藏', note: '知识库', editor: '编辑', compare: '临时对照' };
const draftKey = 'moji:writing:1';
const material = z.object({
  title: z.string(),
  body: z.string(),
  category: z.string().optional(),
  view: z.string().max(24).optional(),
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
function useDraftStorage() {
  const [initial] = useState(recover);
  const [windows, setWindows] = useState<Panel[]>(initial.windows);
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
  return { windows, setWindows, error };
}
function NoteDestination({
  destination,
  notes,
  append,
  close,
}: {
  destination: Material;
  notes: Panel[];
  append: (value: Material, target?: Panel) => void;
  close: () => void;
}) {
  return (
    <Dialog name="写入笔记" close={() => close()}>
      <h2>写入笔记</h2>
      <div className="note-targets">
        <button
          onClick={() => {
            append(destination);
            close();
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
              close();
            }}
          >
            {w.draft?.title || w.draft?.body.slice(0, 42) || '未命名笔记'}
          </button>
        ))}
      </div>
    </Dialog>
  );
}

export function useLibrary({ open, quote, chat }: { open: Open; quote: (m: Material) => void; chat?: ChatChoice }) {
  const { windows, setWindows, error } = useDraftStorage();
  const [revision, refresh] = useState(0);
  const [toast, report] = useState('');
  const [destination, setDestination] = useState<Material>();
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
    report('已收藏');
  }

  const notes = windows.filter((w) => w.draft?.kind === 'note');
  function append(value: Material, target?: Panel) {
    if (!target?.draft) return edit(paper('note', value), true);
    if (target.locked || target.previewing) return report('请先完成这份笔记的编辑。');
    if (target.draft.id && target.draft.id === (value as Paper).id) return report('不能把笔记追加到自身。');
    update(target.key, { draft: combine(target.draft, value), dirty: true, place: 'float', order: Date.now() });
  }
  function renderPanel(w: Panel) {
    return (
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
              ? `${w.draft?.title || (w.draft?.kind === 'note' ? '笔记' : '摘录')}${w.dirty ? ' · 未保存' : ''}`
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
                <RichText identity={w.key} value={w.value.body} preference={w.value.view} />
              </>
            )
          )}
        </div>
      </Frame>
    );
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
        <Bookmark />
        收藏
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
            <NoteDestination
              destination={destination}
              notes={notes}
              append={append}
              close={() => setDestination(undefined)}
            />,
            document.body
          )}
        {windows.map(renderPanel)}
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
