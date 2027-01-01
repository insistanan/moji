import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { diffLines } from 'diff';
import { MB, type DocumentHandle, type DocumentLocation } from '@shared/documents.ts';
import { describe, request } from '../api/index.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { TransferContext } from './References.tsx';
import { chooseDirectory, clearSearchCache, connected, connectFolder, currentFile, disconnect, forgetFolder, observeFolders, permit, recentFolders } from './workspaces.ts';

type Info = { commit?: string; canReconnect: boolean; count: number; unique: number; bytes: number };
type Folder = { doc: DocumentHandle; session?: string };
const sizeText = (bytes: number) => bytes < MB ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / MB).toFixed(1)} MiB`;

export function WorkspacePanel({ doc, session }: Folder) {
  const online = useSyncExternalStore(observeFolders, () => connected(doc.id));
  const [info, setInfo] = useState<Info>();
  const [saved, setSaved] = useState<FileSystemDirectoryHandle>();
  const [selected, select] = useState<FileSystemDirectoryHandle>();
  const [error, report] = useState('');
  const [status, notify] = useState('');
  const [busy, setBusy] = useState(false);
  const [clean, confirmClean] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const job = new AbortController();
    request<Info>('workspaces/info', { ...doc, session }, job.signal).then(setInfo).catch((e) => {
      if (!job.signal.aborted) report(describe(e));
    });
    void recentFolders().then((items) => setSaved(items.find((item) => item.id === doc.id)?.root)).catch((e) => report(describe(e)));
    return () => { job.abort(); pending.current?.abort(); };
  }, [doc.id, session]);
  async function act(action: (signal: AbortSignal) => Promise<void>) {
    report('');
    notify('');
    setBusy(true);
    const controller = new AbortController();
    pending.current = controller;
    try { await action(controller.signal); }
    catch (error) {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) report(describe(error));
    } finally { setBusy(false); }
  }
  async function reconnect(signal: AbortSignal) {
    if (!saved && !selected) {
      if (!chooseDirectory) throw new Error('请使用支持文件夹授权的浏览器。');
      const root = await chooseDirectory({ mode: 'read' });
      if (root.name.normalize('NFC') !== doc.name) throw new Error('目录名称不同，请作为新工作区添加。');
      select(root);
      return;
    }
    const root = saved ? await permit(saved) : selected!;
    await connectFolder(root, signal, { revision: info?.commit, reconnect: doc, session });
    select(undefined);
  }
  return (
    <div className="folder-options">
      {info?.commit && <small>固定提交 · <code>{info.commit}</code></small>}
      {info && <p>已保存 {info.count} 个文件版本，去重后 {info.unique} 份原件，共 {sizeText(info.bytes)}。不含索引和预览。</p>}
      <p>断开后仍能查看已引用的版本。{info?.commit ? '如需读取其他提交或未提交的修改，请另行添加工作区。' : '若要更新内容，请在对话中明确要求读取最新文件。'}</p>
      {selected && <p>无法自动核对「{selected.name}」是否为原目录。确认后，本对话将能按需读取这个目录。若不是原目录，请取消并单独添加。</p>}
      {info && session && !info.canReconnect && <small>此分支仅继承已有引用。如需访问目录，请重新添加文件夹。</small>}
      <div className="document-bar">
        {online && (!session || info?.canReconnect) && <>
          <button disabled={busy} onClick={() => void act(() => disconnect(doc.id))}>断开文件夹</button>
          <button disabled={busy} onClick={() => void act(async () => {
            clearSearchCache(doc.id);
            notify('已请求清空本地搜索缓存，不影响引用版本。');
          })}>清空搜索缓存</button>
        </>}
        {selected && <button disabled={busy} onClick={() => select(undefined)}>取消</button>}
        {!online && info?.canReconnect && <button disabled={busy} onClick={() => void act(reconnect)}>{saved ? '重新授权' : selected ? '确认是原目录并关联' : '重新选择原目录'}</button>}
        {saved && <button disabled={busy} onClick={() => void act(async () => {
          await forgetFolder(doc.id);
          setSaved(undefined);
          notify('已从本浏览器的最近使用中移除。');
        })}>移出最近使用</button>}
        <button disabled={busy} onClick={() => confirmClean(!clean)}>清理未引用文件</button>
      </div>
      {clean && <div>
        <p>清理服务中已超过 24 小时且没有对话或收藏引用的临时附件与过期上传。不会修改电脑中的原文件。</p>
        <div className="rewind-confirm">
          <button onClick={() => confirmClean(false)}>取消</button>
          <button className="pill" disabled={busy} onClick={() => void act(async (signal) => {
            await request('workspaces/cleanup', doc, signal);
            confirmClean(false);
            notify('已完成清理，仍在使用的版本将继续保留。');
          })}>确认清理</button>
        </div>
      </div>}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

async function storedFile(doc: DocumentHandle, signal: AbortSignal) {
  const { key } = await request<{ key: string }>('documents/download', doc, signal);
  const res = await fetch('/api/documents/download/' + encodeURIComponent(key), { signal });
  if (!res.ok) throw new Error('引用版本读取失败，请重新打开。');
  return res.blob();
}
async function hash(file: Blob) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())).join('.');
}
type Comparison = { changed: boolean; reason?: string; oldText?: string; newText?: string };
async function compare(before: Blob, now: Blob, path: string): Promise<Comparison> {
  const [a, b] = await Promise.all([hash(before), hash(now)]);
  if (a === b) return { changed: false };
  if (Math.max(before.size, now.size) > MB || /\.(pdf|docx|xlsx|pptx|png|jpe?g|gif|webp)$/i.test(path))
    return { changed: true, reason: `${sizeText(before.size)} → ${sizeText(now.size)}。仅对 1 MiB 以内的文本显示逐行差异。` };
  const [oldText, newText] = await Promise.all([before.text(), now.text()]);
  if (oldText.includes('\0') || newText.includes('\0') || oldText.includes('\ufffd') || newText.includes('\ufffd'))
    return { changed: true, reason: '无法按 UTF-8 文本比较。' };
  return { changed: true, oldText, newText };
}
function Differences({ value, close }: { value: Comparison; close: () => void }) {
  const [mode, switchTo] = useState<'引用版本' | '目标版本' | '对比差异'>('对比差异');
  const [changes] = useState(() => diffLines(value.oldText!, value.newText!, { timeout: 180, maxEditLength: 5000 }));
  return (
    <Dialog name="文件版本对比" close={close}>
      <div className="document-reader">
        <h2>文件版本对比</h2>
        <div className="document-bar">
          {(['引用版本', '目标版本', '对比差异'] as const).map((label) =>
            <button key={label} aria-pressed={label === mode} onClick={() => switchTo(label)}>{label}</button>)}
        </div>
        <div className="document-body" tabIndex={0}>
          {mode === '对比差异' ? changes ? <pre>{changes.map((item, i) =>
            item.added ? <ins key={i}>{item.value}</ins> : item.removed ? <del key={i}>{item.value}</del> : item.value
          )}</pre> : <p>改动较多，请分别查看两个版本。</p> : <pre>{mode === '引用版本' ? value.oldText : value.newText}</pre>}
        </div>
      </div>
    </Dialog>
  );
}
export function VersionBar({ doc, history, version, location, close }: Folder & {
  history: { versions: DocumentHandle[]; local: boolean; commit?: string };
  version: DocumentHandle; location: DocumentLocation; close: () => void;
}) {
  const online = useSyncExternalStore(observeFolders, () => connected(doc.id)) && history.local;
  const transfer = useContext(TransferContext);
  const [value, setValue] = useState<Comparison>();
  const [error, report] = useState('');
  const [open, show] = useState(false);
  const [refresh, update] = useState(0);
  const [target, select] = useState('');
  const other = history.versions.find((v) => v.id === target);
  const path = location.path;
  useEffect(() => {
    const job = new AbortController();
    setValue(undefined);
    report('');
    if (!other && (!online || (history.commit && !refresh))) return;
    void Promise.all([
      storedFile(version, job.signal),
      other ? storedFile(other, job.signal) : currentFile(doc.id, path, job.signal),
    ]).then(([before, now]) => compare(before, now, path)).then((result) => {
      if (!job.signal.aborted) setValue(result);
    }).catch((e) => { if (!job.signal.aborted) report(describe(e)); });
    return () => job.abort();
  }, [online, refresh, doc.id, version.id, path, other, history.commit]);
  return (
    <div className="document-bar">
      <small>{path} · 引用版本 {version.id.slice(0, 8)}{history.commit && ` · 提交 ${history.commit.slice(0, 10)}`}</small>
      {history.versions.length > 1 && <select aria-label="对比目标" value={target} onChange={(e) => select(e.target.value)}>
        <option value="">{online ? '本地工作目录' : '选择历史版本'}</option>
        {history.versions.map((v, index) => v.id !== version.id && <option key={v.id} value={v.id}>第 {index + 1} 版 · {v.id.slice(0, 8)}</option>)}
      </select>}
      {value && <small role="status">{value.changed ? other ? '两个版本有差异' : '本地文件已更新' : '文件内容一致'} {value.reason}</small>}
      {error && <small role="status">{error}</small>}
      {online && <button onClick={() => { select(''); update(refresh + 1); }}>检查本地变化</button>}
      {value?.oldText !== undefined && <button onClick={() => show(true)}>对比差异</button>}
      {transfer && <button onClick={() => {
        transfer('quote', { title: path, category: '附件', body: `引用版本：${path}`,
          original: { id: version.id, name: version.name, document: version } });
        close();
      }}>引用此版本</button>}
      {open && value?.oldText !== undefined && createPortal(<Differences value={value} close={() => show(false)} />, document.body)}
    </div>
  );
}
