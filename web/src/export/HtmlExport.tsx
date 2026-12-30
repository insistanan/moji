import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { Share, Eye } from 'lucide-react';
import { Dialog } from '../ui/Dialog.tsx';
import type { ChatChoice } from '../../../shared/contracts.ts';
import type { SearchGroup } from '../reading/searchGroups.ts';
import { captureConversation, type Snapshot } from './captureConversation.ts';
import { ExportPreview } from './ExportPreview.tsx';
import { useExportSelection } from './useExportSelection.ts';

type ExportSnapshot = Snapshot & { chat?: ChatChoice };

export function HtmlExport({
  main,
  groups,
  chat,
}: {
  main: HTMLElement | null;
  groups: Map<number, SearchGroup>;
  chat?: ChatChoice;
}) {
  const studio = main?.closest<HTMLElement>('.studio');
  const { picked, setPicked } = useExportSelection(main, groups);
  const [snapshot, setSnapshot] = useState<ExportSnapshot>();
  const [remote, setRemote] = useState(false);
  const hasRemote =
    picked &&
    [...picked].some((node) => node.querySelector('img[src^="http" i],.photo-failed[data-original^="http" i]'));
  function open() {
    if (!main) return;
    if (!picked && matchMedia('(max-width: 900px)').matches && window.getSelection()?.isCollapsed) {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setPicked(new Set());
      return;
    }
    setSnapshot({ ...captureConversation(main, groups, picked), chat });
  }
  return (
    <>
      <button
        type="button"
        title="导出 HTML · 可先划选部分正文"
        aria-label="导出 HTML"
        aria-haspopup="dialog"
        disabled={picked?.size === 0}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          open();
          e.currentTarget.focus({ preventScroll: true });
        }}
      >
        <Share className="export-icon" aria-hidden="true" />
        <span>导出</span>
      </button>
      {picked &&
        studio &&
        createPortal(
          <div className="export-bar">
            <button
              onClick={() => {
                setPicked(undefined);
                setRemote(false);
              }}
            >
              取消
            </button>
            <span aria-live="polite">已选 {picked.size} 项</span>
            {hasRemote && (
              <label>
                <input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} />
                网络图片
              </label>
            )}
            <button className="pill" disabled={!picked.size} onClick={open}>
              <Eye />
              预览
            </button>
          </div>,
          studio
        )}
      {createPortal(
        <AnimatePresence>
          {snapshot && (
            <ExportSheet snapshot={snapshot} quick={!!picked} remote={remote} close={() => setSnapshot(undefined)} />
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}

function ExportSheet({
  snapshot,
  quick,
  remote,
  close,
}: {
  snapshot: ExportSnapshot;
  quick: boolean;
  remote: boolean;
  close: () => void;
}) {
  const { messages, selection } = snapshot;
  const [excerpt, setExcerpt] = useState(!!selection.length);
  const last = messages.at(-1)?.turn;
  const [chosen, setChosen] = useState(() => new Set(messages.filter((m) => m.turn === last && m.role !== '来源')));
  const [autoTitle, setAutoTitle] = useState(false);
  const [name, setName] = useState('');
  const [showRemote, setShowRemote] = useState(remote);
  const [preview, setPreview] = useState(quick && !!messages.length);
  const list = useRef<HTMLDivElement>(null);
  const selected = useMemo(
    () => (quick ? messages : excerpt ? selection : messages.filter((m) => chosen.has(m))),
    [quick, messages, selection, chosen, excerpt]
  );
  const hasRemote = selected.some((item) => item.body.querySelector('img[src^="http" i]'));
  useEffect(() => {
    const box = list.current;
    const first = box?.querySelector<HTMLElement>('label:has(:checked)');
    if (box && first) box.scrollTop = first.offsetTop - box.clientHeight / 3;
  }, [excerpt, preview]);
  return (
    <Dialog name="导出 HTML" variant="export-sheet" close={close}>
      {preview ? (
        <ExportPreview
          chat={snapshot.chat}
          entries={selected}
          custom={name.trim() || (autoTitle ? '' : selected[0]?.label.slice(0, 48) || '对话摘录')}
          remote={showRemote}
          back={() => (quick ? close() : setPreview(false))}
        />
      ) : (
        <>
          <h2>导出 HTML</h2>
          <fieldset>
            <label className="export-title">
              网页标题
              <input
                value={name}
                placeholder="留空使用首条摘录"
                maxLength={100}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {!name.trim() && (
              <label className="export-remote">
                <input type="checkbox" checked={autoTitle} onChange={(e) => setAutoTitle(e.target.checked)} />
                预览时由 AI 拟题
              </label>
            )}
            {!!selection.length && (
              <div className="entry-mode">
                <button aria-pressed={excerpt} onClick={() => setExcerpt(true)}>
                  划选片段
                </button>
                <button aria-pressed={!excerpt} onClick={() => setExcerpt(false)}>
                  按消息选择
                </button>
              </div>
            )}
            {!excerpt && (
              <div className="export-scopes">
                <button onClick={() => setChosen(new Set(messages))}>全选</button>
                <button
                  onClick={() => setChosen(new Set(messages.filter((m) => m.role === '回答' || m.role === '图片')))}
                >
                  只选回答
                </button>
                <button onClick={() => setChosen(new Set())}>清空</button>
              </div>
            )}
            <div className="export-list" ref={list}>
              {(excerpt ? selection : messages).map((part, i) => (
                <label key={i} title={part.label}>
                  {!excerpt && (
                    <input
                      type="checkbox"
                      checked={chosen.has(part)}
                      onChange={() => {
                        const next = new Set(chosen);
                        if (!next.delete(part)) next.add(part);
                        setChosen(next);
                      }}
                    />
                  )}
                  <small>{part.role}</small>
                  <span>{part.label}</span>
                </label>
              ))}
              {!messages.length && <p>还没有可导出的消息。</p>}
            </div>
            {hasRemote && (
              <label className="export-remote">
                <input type="checkbox" checked={showRemote} onChange={(e) => setShowRemote(e.target.checked)} />
                显示网络图片
                <small>{showRemote ? '预览与打开网页时将联网加载' : '仅保留图片链接'}</small>
              </label>
            )}
          </fieldset>
          <div className="export-footer">
            <small>{excerpt ? '划选片段' : `已选 ${selected.length} 项`}</small>
            <button className="pill" disabled={!selected.length} onClick={() => setPreview(true)}>
              <Eye />
              预览
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
