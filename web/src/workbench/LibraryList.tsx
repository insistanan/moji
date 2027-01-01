import { createPortal } from 'react-dom';
import { Dialog } from '../ui/Dialog.tsx';
import { useEffect, useRef, useState } from 'react';
import { useRemembered } from './windowMemory.tsx';
import { isImageType } from '@shared/media/images.ts';
import { Upload } from 'lucide-react';
import { request, describe } from '../api/index.ts';
import { drag, MaterialTools, mime, receive, RichText, type Material } from './References.tsx';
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
import { importImage } from './files.ts';
import { type Kind, type Paper, type Saved, paper } from './paper.ts';

function useLibraryPage(kind: Kind, revision: number) {
  const [offset, setOffset] = useRemembered('offset', 0);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useRemembered('query', '');
  const [selectedId, select] = useRemembered<string | undefined>('selectedId', undefined);
  const [items, setItems] = useState<Saved[]>();
  const [selected, setSelected] = useState<Saved>();
  const [error, setError] = useState('');
  const [previewError, reportPreview] = useState('');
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
    if (!selectedId) return setSelected(undefined);
    reportPreview('');
    const job = new AbortController();
    request<Saved>('paper/' + selectedId, undefined, job.signal).then(
      (item) => {
        if (!job.signal.aborted) setSelected(item);
      },
      (e) => {
        if (job.signal.aborted) return;
        reportPreview(describe(e));
        select(undefined);
      }
    );
    return () => job.abort();
  }, [revision, selectedId]);
  function filter(value: string) {
    reportPreview('');
    select(undefined);
    setOffset(0);
    setQuery(value);
  }
  return { offset, setOffset, more, query, filter, items, selected, select, error: previewError || error };
}

export function LibraryList({
  kind,
  revision,
  edit,
  collect,
  report,
  lock,
}: {
  kind: Kind;
  lock: (value: boolean) => void;
  revision: number;
  edit: (value: Paper) => void;
  collect: (m: Material) => Promise<void>;
  report: (s: string) => void;
}) {
  const { offset, setOffset, more, query, filter, items, selected, select, error } = useLibraryPage(kind, revision);
  const picker = useRef<HTMLInputElement>(null);
  const [upload, setUpload] = useState<LocalDocument>();
  const [unlock, choosePassword] = useState<LocalDocument>();
  const decision = useRef<(ok: boolean) => void>(undefined);
  const [retry, setRetry] = useState<LocalDocument>();
  const busy = useRef(false);
  async function ingest(files: InputFile[] | Promise<InputFile[]>, resume?: LocalDocument) {
    if (busy.current || (retry && !resume)) return report('请先完成或取消当前导入。');
    busy.current = true;
    lock(true);
    try {
      const items = resume ? [resume] : groupVolumes(await files);
      for (const file of items) {
        if (file instanceof File && isImageType(file.type)) {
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
      lock(false);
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
          onChange={(e) => filter(e.target.value)}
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
            <button onClick={() => select(undefined)}> ← 返回</button>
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
          <RichText identity={selected.id + '-' + selected.revision} value={selected.body} preference={selected.view} />
        </>
      ) : items ? (
        <>
          {items.map((item) => (
            <button key={item.id} className="paper-entry" onClick={() => select(item.id)}>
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
