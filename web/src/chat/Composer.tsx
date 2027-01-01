import { useRef, useState, type RefObject } from 'react';
import { motion } from 'motion/react';
import { ArrowUp, Globe2, Image, Paperclip, Square, FolderPlus, X } from 'lucide-react';
import type { ApprovalKind, Settings } from '@shared/settings/channels.ts';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Page } from '@shared/chat/events.ts';
import { directory, dropped, type InputFile } from '../workbench/documents.ts';
import { DocumentButton, Password } from '../workbench/DocumentReader.tsx';
import { AttachmentTray } from './AttachmentTray.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import type { useComposer } from './useComposer.ts';

interface Props {
  prompt: RefObject<HTMLTextAreaElement | null>;
  composer: ReturnType<typeof useComposer>;
  settings?: Settings;
  id?: string;
  page?: Page;
  available: boolean;
  busy: boolean;
  canSend: boolean;
  active: Record<ApprovalKind, boolean>;
  attach: (files: () => InputFile[] | Promise<InputFile[]>) => void;
  choose: (kind: ApprovalKind) => void;
  connect: () => void;
  select: (choice: ChatChoice) => void;
  send: () => void;
  stop: (run: string) => void;
}

import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../ui/Dialog.tsx';
import { describe } from '../api/index.ts';
import { chooseDirectory, connectFolder, disconnect, snapshot, recentFolders, permit, forgetFolder } from '../workbench/workspaces.ts';

type FolderChoice = { root?: FileSystemDirectoryHandle; error?: string };
function FolderDialog({ choice, close, composer, attach, fallback }: Pick<Props, 'composer' | 'attach'> & {
  choice: FolderChoice; close: () => void; fallback: () => void;
}) {
  const [error, report] = useState(choice.error);
  const [saving, setSaving] = useState(false);
  const [git, setGit] = useState(false);
  const [revision, setRevision] = useState('HEAD');
  const [remember, setRemember] = useState(false);
  const [recent, setRecent] = useState<Awaited<ReturnType<typeof recentFolders>>>([]);
  const [selected, setSelected] = useState('');
  const saved = recent.find((item) => item.id === selected);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    if (chooseDirectory && !choice.root) void recentFolders().then(setRecent).catch((e) => report(describe(e)));
    return () => controller.current?.abort();
  }, [choice.root]);
  const [copy, setCopy] = useState(!chooseDirectory && !choice.root);
  async function add() {
    report(undefined);
    if (!choice.root && !chooseDirectory) {
      fallback();
      close();
      return;
    }
    const job = new AbortController();
    controller.current = job;
    setSaving(true);
    try {
      const root = choice.root ?? await (saved ? permit(saved.root) : chooseDirectory!({ mode: 'read' }));
      job.signal.throwIfAborted();
      if (copy) {
        const file = await snapshot(root, job.signal);
        attach(() => [file]);
      } else {
        const doc = await connectFolder(root, job.signal, { remember, revision: git ? revision.trim() || 'HEAD' : undefined });
        try {
          await composer.addAttachments([], [doc]);
        } catch (error) {
          await disconnect(doc.id);
          throw error;
        }
      }
      close();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) report(describe(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Dialog name="添加文件夹" close={close}>
      <h2>{choice.root?.name ?? '添加文件夹'}</h2>
      {error && <p role="alert">{error}</p>}
      {!choice.error && (
        <>
          {chooseDirectory || choice.root ? (
            <>
              <label className="document-hit">
                <span><input type="radio" name="folder-mode" checked={!copy} disabled={saving} onChange={() => setCopy(false)} /> 按需读取</span>
                <small>本地搜索，只读访问。打开的文件会保存到当前服务，目录、匹配片段和读取内容可发送给模型。请保持此页面打开。</small>
              </label>
              <label className="document-hit">
                <span><input type="radio" name="folder-mode" checked={copy} disabled={saving} onChange={() => setCopy(true)} /> 保存快照</span>
                <small>将筛选后的全部文件作为附件保存，适合离线回看和跨设备阅读。</small>
              </label>
              {!!recent.length && <div className="document-bar">
                <select aria-label="最近使用的文件夹" value={selected} disabled={saving} onChange={(e) => {
                  const entry = recent.find((r) => r.id === e.target.value);
                  setSelected(e.target.value);
                  setGit(!!entry?.commit);
                  setRevision(entry?.commit ?? 'HEAD');
                  setRemember(false);
                  setCopy(false);
                }}>
                  <option value="">选择新目录</option>
                  {recent.map((r) => <option value={r.id} key={r.id}>{r.root.name} · {r.commit?.slice(0, 8) ?? '工作目录'}</option>)}
                </select>
                {saved && <button type="button" disabled={saving} onClick={() => void forgetFolder(saved.id).then(() => {
                  setRecent(recent.filter((r) => r.id !== saved.id));
                  setSelected('');
                  setGit(false);
                }).catch((e) => report(describe(e)))}>移出最近使用</button>}
              </div>}
              {!copy && <div className="folder-options">
                <label><input type="checkbox" checked={git} disabled={saving} onChange={(e) => setGit(e.target.checked)} /> 固定 Git 提交，不含未提交的修改</label>
                {git && <label>提交编号或 HEAD<input value={revision} disabled={saving} maxLength={40} onChange={(e) => setRevision(e.target.value)} /></label>}
                {!saved && <label><input type="checkbox" checked={remember} disabled={saving} onChange={(e) => setRemember(e.target.checked)} /> 在此浏览器记住目录，方便下次关联</label>}
              </div>}
              <p className="rewind-description">遵循 .gitignore，排除隐藏项、常见依赖、构建产物和密钥文件。请勿选择含私密资料的目录。</p>
            </>
          ) : (
            <p>当前浏览器不支持只读目录授权。可改用支持此功能的浏览器，或选择快照，上传除隐藏项和依赖目录以外的全部文件。</p>
          )}
          {saving && <p role="status">{copy ? '正在整理快照…' : '正在连接文件夹…'}</p>}
        </>
      )}
      <div className="rewind-confirm">
        <button type="button" onClick={close}>取消</button>
        {!choice.error && <button type="button" className="pill" disabled={saving} onClick={() => void add()}>
          {choice.root ? '添加文件夹' : copy ? '选择快照目录' : '选择文件夹'}
        </button>}
      </div>
    </Dialog>
  );
}

function DraftDocuments({ composer, inputLocked, page }: Pick<Props, 'composer' | 'page'> & { inputLocked: boolean }) {
  if (!composer.documents.length) return null;
  return (
    <div className="document-tray">
      {composer.documents.map((doc, i) => (
        <div className="document-draft" key={i}>
          <DocumentButton doc={doc} session={page?.recovery ? page.id : undefined} />
          {'snapshot' in doc && !doc.saved && <Password doc={doc} />}
          <button disabled={inputLocked} aria-label="移除附件" onClick={() => {
            if ('count' in doc && doc.count === 0) void disconnect(doc.id).catch(console.error);
            composer.removeDocument(i);
          }}>
            <X />
          </button>
          {'snapshot' in doc && !!doc.snapshot.warnings.length && <small>部分内容未读取，点击查看</small>}
        </div>
      ))}
      {composer.documents.some((doc) => 'snapshot' in doc || doc.count > 0) && (
        <small>发送、预览或备份撤回草稿时，附件原件会上传到当前服务。发送后模型可按需读取。</small>
      )}
    </div>
  );
}
function ToolChoices({ active, available, choose, page }: Pick<Props, 'active' | 'available' | 'choose' | 'page'>) {
  const pending = page?.pending;
  return (
    <>
      <button
        aria-label="本对话自动搜索与读取网页"
        title={active.search ? '已开启自动搜索，点击改为先询问' : '允许本对话自动搜索与读取网页'}
        aria-pressed={active.search}
        disabled={!available}
        onClick={() => choose('search')}
      >
        <Globe2 />
        <span>搜索</span>
      </button>
      <button
        aria-label="本对话自动生图与改图，可能产生费用"
        title={active.image ? '已开启自动生图，点击改为先询问' : '允许本对话自动生图与改图，可能产生费用'}
        aria-pressed={active.image}
        disabled={!available || (pending?.toolName === 'image_edit' && !pending.sourceImage)}
        onClick={() => choose('image')}
      >
        <Image />
        <span>生图</span>
      </button>
    </>
  );
}
export function Composer({
  prompt,
  composer,
  id,
  page,
  settings,
  available,
  canSend,
  busy,
  active,
  attach,
  choose,
  connect,
  select,
  send,
  stop,
}: Props) {
  const { text, images, change } = composer;
  const running = page?.run;
  const inputLocked = busy || (!!id && !page);
  const folder = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [choice, selectFolder] = useState<FolderChoice>();
  useEffect(() => selectFolder(undefined), [id]);
  return (
    <motion.div
      className="composer"
      layout="position"
      layoutDependency={!!id}
      transition={{ layout: { type: 'spring', stiffness: 235, damping: 31, mass: 0.95 } }}
      data-dragging={dragging}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files);
        if (!files.length) return;
        e.preventDefault();
        attach(() => files);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = inputLocked ? 'none' : 'copy';
        setDragging(!inputLocked);
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false);
      }}
      onDrop={(e) => {
        setDragging(false);
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        if (inputLocked) return;
        const items = Array.from(e.dataTransfer.items).filter((item) => item.kind === 'file');
        const dir = items.find((item) => item.webkitGetAsEntry?.()?.isDirectory) as
          (DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemDirectoryHandle | null> }) | undefined;
        if (!dir) return attach(() => dropped(e.dataTransfer));
        if (items.length !== 1 || !dir.getAsFileSystemHandle) {
          selectFolder({ error: '请单独拖入一个文件夹，或使用添加文件夹按钮选择目录。' });
          return;
        }
        void dir.getAsFileSystemHandle().then((root) => {
          selectFolder(root ? { root } : { error: '无法打开拖入的文件夹，请重新选择。' });
        }).catch((error) => selectFolder({ error: describe(error) }));
      }}
    >
      {choice && createPortal(
        <FolderDialog choice={choice} composer={composer} attach={attach} close={() => selectFolder(undefined)}
          fallback={() => folder.current?.click()} />,
        document.body
      )}
      <input
        hidden
        type="file"
        ref={picker}
        multiple
        title="支持文档、图片、压缩包和分卷"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          if (files.length) attach(() => files);
          e.currentTarget.value = '';
        }}
      />
      <input
        hidden
        type="file"
        multiple
        ref={folder}
        {...{ webkitdirectory: '' }}
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          if (files.length) attach(() => [directory(files)]);
          e.currentTarget.value = '';
        }}
      />
      <DraftDocuments composer={composer} page={page} inputLocked={inputLocked} />
      <AttachmentTray images={images} remove={composer.removeImage} disabled={inputLocked} />
      <textarea
        rows={1}
        ref={prompt}
        aria-label="输入想法"
        value={text}
        onChange={(e) => change(e.target.value)}
        readOnly={inputLocked}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey && (!running || canSend)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={
          dragging ? '松开添加附件' : images.length ? '想了解这些图片的什么？' : id ? '接着说…' : '今天想聊什么？'
        }
      />
      <div className="tools">
        <button
          className="attach-button"
          aria-label="添加图片或文件"
          title="添加图片、文档、代码、ZIP、7Z、RAR 或分卷"
          disabled={inputLocked}
          onClick={() => picker.current?.click()}
        >
          <Paperclip />
        </button>
        <button
          aria-label="添加文件夹"
          title="关联只读文件夹或保存快照"
          disabled={inputLocked || !available}
          onClick={() => selectFolder({})}
        >
          <FolderPlus />
        </button>
        <ToolChoices active={active} available={available} choose={choose} page={page} />
        <ModelPicker key={id} settings={settings} disabled={!settings || busy} connect={connect} select={select} />
        {running && !canSend ? (
          <button className="send" aria-label="停止" disabled={busy} onClick={() => stop(running)}>
            <Square fill="currentColor" />
          </button>
        ) : (
          <button className="send" aria-label="发送" disabled={!canSend} onClick={send}>
            <ArrowUp />
          </button>
        )}
      </div>
    </motion.div>
  );
}
