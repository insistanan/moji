import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, Pencil } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import { api, describe } from '../api/index.ts';
import type { Excerpt } from './captureConversation.ts';
import { composeDocument, downloadDocument, serializePage, setPageTitle, setSeal, titleMaterial } from './exportDocument.ts';

interface Props {
  chat?: ChatChoice;
  entries: Excerpt[];
  custom: string;
  remote: boolean;
  back: () => void;
}

export function ExportPreview({ chat, entries, custom, remote, back }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<{ doc: Document; html: string }>();
  const [pageError, setPageError] = useState('');
  const [title, setTitle] = useState(custom);
  const [titleError, setTitleError] = useState('');
  const [seal, setSealEnabled] = useState(false);
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pending = !editing && !title && !titleError;
  useEffect(() => {
    const task = new AbortController();
    composeDocument(entries, custom, remote, task.signal)
      .then((doc) => {
        if (!task.signal.aborted) setPage({ doc, html: serializePage(doc) });
      })
      .catch((e) => {
        if (!task.signal.aborted) setPageError(describe(e));
      });
    return () => task.abort();
  }, [entries, custom, remote]);

  useEffect(() => {
    if (custom || editing || pageError) return;
    if (!chat) {
      setTitleError('未连接对话模型，请手动填写标题。');
      return;
    }
    const task = new AbortController();
    api
      .title(chat, titleMaterial(entries), task.signal)
      .then((result) => {
        if (!task.signal.aborted) setTitle(result.title);
      })
      .catch((e) => {
        if (!task.signal.aborted) setTitleError(describe(e));
      });
    return () => task.abort();
  }, [chat, entries, custom, attempt, editing, pageError]);

  // 只替换标题，保留预览中的滚动位置，不让网络图片重新加载。
  function syncPreview() {
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    setPageTitle(doc, title.trim(), pending);
    setSeal(doc, seal);
  }
  useLayoutEffect(syncPreview, [page, title, pending, seal]);
  function download() {
    if (!page || !title.trim()) return;
    setPageTitle(page.doc, title.trim(), false);
    setSeal(page.doc, seal);
    downloadDocument(serializePage(page.doc), title.trim());
  }
  return (
    <>
      <h2>导出预览</h2>
      {page ? (
        <iframe
          ref={frame}
          sandbox="allow-same-origin"
          title="网页预览"
          referrerPolicy="no-referrer"
          srcDoc={page.html}
          onLoad={syncPreview}
        />
      ) : pageError ? (
        <p role="alert">{pageError}</p>
      ) : (
        <div className="page-loading" role="status">
          正在整理网页…
        </div>
      )}
      {titleError && (
        <div className="title-failed" role="alert">
          {titleError}
          {chat && (
            <button
              onClick={() => {
                setTitleError('');
                setAttempt((n) => n + 1);
              }}
            >
              重试
            </button>
          )}
        </div>
      )}
      {editing && (
        <input
          autoFocus
          aria-label="网页标题"
          maxLength={100}
          placeholder="填写网页标题"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      )}
      <div className="export-footer preview-actions">
        <button className="export-back" onClick={back}>
          <ArrowLeft />
          返回选择
        </button>
        {page && (
          <label className="export-remote">
            <input type="checkbox" checked={seal} onChange={(e) => setSealEnabled(e.target.checked)} />
            小鸡落款
          </label>
        )}
        {!editing && !pageError && (
          <button
            className="edit-title"
            aria-label="编辑标题"
            title="编辑标题"
            onClick={() => {
              setEditing(true);
              setTitleError('');
            }}
          >
            <Pencil />
          </button>
        )}
        <button className="pill" disabled={!page || !title.trim()} onClick={download}>
          <Download />
          下载 HTML
        </button>
      </div>
    </>
  );
}
