import { useRef, useState, type RefObject } from 'react';
import { motion } from 'motion/react';
import { ArrowUp, Globe2, Image, Paperclip, Square } from 'lucide-react';
import { imageTypes, type ApprovalKind, type ChatChoice, type Page, type Settings } from '../../../shared/contracts.ts';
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
  attach: (files: File[]) => void;
  choose: (kind: ApprovalKind) => void;
  connect: () => void;
  select: (choice: ChatChoice) => void;
  send: () => void;
  stop: (run: string) => void;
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
  const pending = page?.pending;
  const running = page?.run;
  const inputLocked = busy || (!!id && !page);
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <motion.div
      className="composer"
      layout="position"
      layoutDependency={!!id}
      transition={{ layout: { type: 'spring', stiffness: 235, damping: 31, mass: .95 } }}
      data-dragging={dragging}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files);
        if (!files.length) return;
        e.preventDefault();
        attach(files);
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
        attach(Array.from(e.dataTransfer.files));
      }}
    >
      <input
        hidden
        type="file"
        ref={picker}
        multiple
        accept={imageTypes.join(',')}
        onChange={(e) => {
          attach(Array.from(e.currentTarget.files ?? []));
          e.currentTarget.value = '';
        }}
      />
      <AttachmentTray images={images} remove={composer.removeImage} disabled={inputLocked} />
      <textarea
        rows={1}
        ref={prompt}
        aria-label="输入想法"
        value={text}
        onChange={(e) => change(e.target.value)}
        readOnly={inputLocked}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey && !running) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={
          dragging
            ? '松开添加图片'
            : images.length
              ? '想了解这些图片的什么？'
              : id
                ? '接着说…'
                : '今天想聊什么？'
        }
      />
      <div className="tools">
        <button
          className="attach-button"
          aria-label="添加图片"
          title="添加图片，也可以粘贴或拖入图片"
          disabled={inputLocked}
          onClick={() => picker.current?.click()}
        >
          <Paperclip />
        </button>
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
        <ModelPicker key={id} settings={settings} disabled={!settings || busy} connect={connect} select={select} />
        {running ? (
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
