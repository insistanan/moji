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

function DraftDocuments({ composer, inputLocked }: Pick<Props, 'composer'> & { inputLocked: boolean }) {
  if (!composer.documents.length) return null;
  return (
    <div className="document-tray">
      {composer.documents.map((doc, i) => (
        <div className="document-draft" key={i}>
          <DocumentButton doc={doc} />
          {'snapshot' in doc && !doc.saved && <Password doc={doc} />}
          <button disabled={inputLocked} aria-label="移除附件" onClick={() => composer.removeDocument(i)}>
            <X />
          </button>
          {'snapshot' in doc && !!doc.snapshot.warnings.length && <small>部分内容未读取，点击查看</small>}
        </div>
      ))}
      <small>发送、预览或备份撤回草稿时，原件会上传到当前服务。发送后模型可按需读取。</small>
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
        attach(() => dropped(e.dataTransfer));
      }}
    >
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
      <DraftDocuments composer={composer} inputLocked={inputLocked} />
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
          title="添加文件夹快照"
          disabled={inputLocked}
          onClick={() => folder.current?.click()}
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
