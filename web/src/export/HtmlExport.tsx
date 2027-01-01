import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { Share, Eye, Sparkles } from 'lucide-react';
import { Dialog } from '../ui/Dialog.tsx';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import { localImageId } from '@shared/media/images.ts';
import type { ExportScope, SnapshotEntry } from '@shared/export/protocol.ts';
import type { SearchGroup } from '../reading/searchGroups.ts';
import { captureConversation, excerptText, type Excerpt, type Snapshot } from './captureConversation.ts';
import { ExportPreview } from './ExportPreview.tsx';
import { ExportPrepare } from './ExportPrepare.tsx';
import { LazyStudio } from './LazyStudio.tsx';
import { useExportSelection } from './useExportSelection.ts';

type ExportSnapshot = Snapshot & { chat?: ChatChoice };

function readResume(sessionId?: string) {
  if (!sessionId) return undefined;
  try {
    return localStorage.getItem(`talk:export:${sessionId}`) ?? undefined;
  } catch {
    return undefined;
  }
}

function scopeEntries(entries: Excerpt[]): SnapshotEntry[] {
  // 完整回答保留已选块原文；局部划选只用白名单快照，不按消息 ID 补全。
  return entries.map((entry) => {
    const links = entry.role === '来源' ? Array.from(entry.body.querySelectorAll('a'), (a) => a.href) : [];
    const text = links.length ? '' : (entry.materialText ?? excerptText(entry.body));
    const images = Array.from(entry.body.querySelectorAll('img'))
      .map((image) => localImageId(image.getAttribute('src') ?? ''))
      .filter((id) => id !== undefined);
    return {
      role: entry.role,
      turn: entry.turn,
      text,
      images,
      ...(links.length ? { links } : {}),
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
    };
  });
}

export function HtmlExport({
  main,
  groups,
  chat,
  settings,
  sessionId,
  onAiOpen,
}: {
  main: HTMLElement | null;
  groups: Map<number, SearchGroup>;
  chat?: ChatChoice;
  settings?: Settings;
  sessionId?: string;
  onAiOpen?: (open: boolean) => void;
}) {
  const studio = main?.closest<HTMLElement>('.studio');
  const { picked, setPicked } = useExportSelection(main, groups);
  const [snapshot, setSnapshot] = useState<ExportSnapshot>();
  const [remote, setRemote] = useState(false);
  const [ai, setAi] = useState<{ scope: ExportScope; label: string }>();
  const [studioId, setStudioId] = useState<string>();
  const [resumeId, setResumeId] = useState<string | undefined>(() => readResume(sessionId));
  useEffect(() => {
    setSnapshot(undefined);
    setAi(undefined);
    setStudioId(undefined);
    setResumeId(readResume(sessionId));
  }, [sessionId]);
  function rememberExport(id: string) {
    if (!sessionId) return;
    try {
      localStorage.setItem(`talk:export:${sessionId}`, id);
    } catch {
      // 本地存储不可用时仅影响“继续上次设计”入口，不阻断导出。
    }
    setResumeId(id);
  }
  const hasRemote =
    picked &&
    [...picked].some((node) => node.querySelector('img[src^="http" i],.photo-failed[data-original^="http" i]'));
  function open() {
    if (!main) return;
    setResumeId(readResume(sessionId));
    if (!picked && matchMedia('(max-width: 900px)').matches && window.getSelection()?.isCollapsed) {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      setPicked(new Set());
      return;
    }
    setSnapshot({ ...captureConversation(main, groups, picked), chat });
  }
  function openAiFromConversation(selection?: Excerpt[]) {
    if (!sessionId) return;
    if (!selection) {
      setSnapshot(undefined);
      setAi({ scope: { kind: 'conversation' }, label: '用当前对话中已提交的消息整理要点，不包含附件原件和其他分支。' });
      return;
    }
    if (!selection.length) return;
    const entries = scopeEntries(selection);
    setSnapshot(undefined);
    setAi({ scope: { kind: 'selection', entries }, label: '只将已选内容交给当前模型整理，不会补全整段对话。' });
  }
  function openAi() {
    if (main && picked?.size) openAiFromConversation(captureConversation(main, groups, picked).messages);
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
            <button
              className="pill ai-entry"
              disabled={!picked.size || !sessionId}
              title={sessionId ? '用所选内容设计一页网页' : undefined}
              onClick={() => openAi()}
            >
              <Sparkles />
              AI 设计网页
            </button>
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
            <ExportSheet
              snapshot={snapshot}
              quick={!!picked}
              remote={remote}
              close={() => setSnapshot(undefined)}
              ai={sessionId ? openAiFromConversation : undefined}
              resume={
                sessionId && resumeId
                  ? () => {
                      setSnapshot(undefined);
                      setStudioId(resumeId);
                    }
                  : undefined
              }
            />
          )}
        </AnimatePresence>,
        document.body
      )}
      {ai &&
        sessionId &&
        createPortal(
          <ExportPrepare
            sessionId={sessionId}
            chat={chat}
            settings={settings}
            scope={ai.scope}
            scopeLabel={ai.label}
            onClose={() => {
              setAi(undefined);
              onAiOpen?.(false);
            }}
            onOpenStudio={(id) => {
              setAi(undefined);
              rememberExport(id);
              setStudioId(id);
              onAiOpen?.(true);
            }}
          />,
          document.body
        )}
      {studioId &&
        sessionId &&
        createPortal(
          <LazyStudio
            onBackToText={() => {
              setStudioId(undefined);
              open();
            }}
            exportId={studioId}
            sessionId={sessionId}
            chat={chat}
            settings={settings}
            onClose={() => {
              setStudioId(undefined);
              onAiOpen?.(false);
            }}
          />,
          document.body
        )}
    </>
  );
}

import { useContext } from 'react';
import { WorkspaceSources } from '../workbench/workspaceSources.ts';

function ExportSheet({
  snapshot,
  quick,
  remote,
  close,
  ai,
  resume,
}: {
  snapshot: ExportSnapshot;
  quick: boolean;
  remote: boolean;
  close: () => void;
  ai?: (selection?: Excerpt[]) => void;
  resume?: () => void;
}) {
  const { messages, selection } = snapshot;
  const [excerpt, setExcerpt] = useState(!!selection.length);
  const last = messages.at(-1)?.turn;
  const [chosen, setChosen] = useState(() => new Set(quick ? messages : messages.filter((m) => m.turn === last && m.role !== '来源')));
  const [autoTitle, setAutoTitle] = useState(false);
  const [name, setName] = useState('');
  const [showRemote, setShowRemote] = useState(remote);
  const liveSources = useContext(WorkspaceSources);
  const [sources] = useState(() => new Map(liveSources));
  const [includeSources, setIncludeSources] = useState(false);
  const canInclude = (item: Excerpt) => item.role === '回答' && !!item.messageId && sources.has(item.messageId);
  const [preview, setPreview] = useState(quick && !!messages.length && !messages.some(canInclude));
  const list = useRef<HTMLDivElement>(null);
  const selected = useMemo(
    () => excerpt ? selection : messages.filter((m) => chosen.has(m)),
    [messages, selection, chosen, excerpt]
  );
  const exported = useMemo(() => {
    if (!includeSources || excerpt || !selected.some(canInclude)) return selected;
    const seen = new Set<string>();
    return selected.map((item) => {
      const notes = item.role === '回答' && item.messageId && sources.get(item.messageId);
      if (!notes || seen.has(notes)) return item;
      seen.add(notes);
      const body = item.body.cloneNode(true) as HTMLElement;
      const heading = body.ownerDocument.createElement('h3');
      heading.textContent = '本轮工作区摘录';
      const block = body.ownerDocument.createElement('pre');
      block.textContent = notes;
      body.append(heading, block);
      return { ...item, body };
    });
  }, [selected, includeSources, excerpt, sources]);
  const hasRemote = selected.some((item) => item.body.querySelector('img[src^="http" i]'));
  useEffect(() => {
    const box = list.current;
    const first = box?.querySelector<HTMLElement>('label:has(:checked)');
    if (box && first) box.scrollTop = first.offsetTop - box.clientHeight / 3;
  }, [excerpt, preview]);
  function exportActions() {
    return (
      <div className="export-footer">
        <small>{excerpt ? '划选片段' : `已选 ${selected.length} 项`}</small>
        {resume && (
          <button className="ai-link export-resume" onClick={resume} title="继续上次的 AI 网页设计">
            继续上次 AI 设计
          </button>
        )}
        {ai && (
          <button
            className="pill ai-entry"
            disabled={!selected.length}
            onClick={() => ai(selected)}
            title="只用已选内容设计一页网页"
          >
            <Sparkles />
            AI 设计网页
          </button>
        )}
        {ai && !excerpt && !quick && (
          <button className="ai-link" type="button" onClick={() => ai()}>
            用整个对话设计
          </button>
        )}
        <button className="pill" disabled={!selected.length} onClick={() => setPreview(true)}>
          <Eye />
          预览
        </button>
      </div>
    );
  }
  return (
    <Dialog name="导出 HTML" variant="export-sheet" close={close}>
      {preview ? (
        <ExportPreview
          chat={snapshot.chat}
          entries={exported}
          custom={name.trim() || (autoTitle && exported === selected ? '' : selected[0]?.label.slice(0, 48) || '对话摘录')}
          remote={showRemote}
          back={() => (quick && !messages.some(canInclude) ? close() : setPreview(false))}
        />
      ) : (
        <>
          <h2>导出 HTML</h2>
          <fieldset>
            {!excerpt && selected.some(canInclude) && (
              <label className="export-remote">
                <input type="checkbox" checked={includeSources} onChange={(e) => {
                  setIncludeSources(e.target.checked);
                  if (e.target.checked) setAutoTitle(false);
                }} />
                附上所选回答当轮的工作区摘录
                <small>仅用于普通 HTML 预览与下载，含相对路径和原文片段，不含文件原件。</small>
              </label>
            )}
            <label className="export-title">
              网页标题
              <input
                value={name}
                placeholder="留空使用首条摘录"
                maxLength={100}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {!name.trim() && exported === selected && (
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
          {exportActions()}
        </>
      )}
    </Dialog>
  );
}
