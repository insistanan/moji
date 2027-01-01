import { useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { imageId, isImageType, maxImageBytes, maxImages } from '@shared/media/images.ts';
import type { Page } from '@shared/chat/events.ts';
import type { UserMessage } from '@shared/chat/messages.ts';
import { api, describe } from '../api/index.ts';
import { useWindowMemory } from '../workbench/windowMemory.tsx';

import { documentHandle, type DocumentHandle } from '@shared/documents.ts';
import { attachmentLimit, saveDocument, type LocalDocument } from '../workbench/documents.ts';

export type DraftImage = string | File;
export async function storeImages(images: DraftImage[]) {
  const ids: string[] = [];
  for (const image of images) {
    if (typeof image === 'string') ids.push(image);
    else ids.push((await api.upload(image)).blobId);
  }
  return ids;
}

type DraftDocument = DocumentHandle | LocalDocument;
export async function storeDocuments(docs: DraftDocument[]) {
  const result: DocumentHandle[] = [];
  for (const doc of docs) result.push('snapshot' in doc ? await saveDocument(doc) : doc);
  return result;
}
const storedDocuments = z.array(documentHandle).default([]);
const storedImages = z.array(z.string().regex(imageId)).default([]);
const input = z.object({ text: z.string(), images: storedImages, documents: storedDocuments });
const backup = z.object({
  windowKey: z.string().optional(),
  token: z.uuid(),
  previousLeaf: z.string(),
  before: input,
  restoredText: z.string(),
  restoredImages: storedImages,
  restoredDocuments: storedDocuments,
  edited: input.optional(),
});
export type Input = { text: string; images: DraftImage[]; documents: DraftDocument[] };
type Backup = z.infer<typeof backup>;
const blank: Input = { text: '', images: [], documents: [] };
const key = (id: string) => `talk:rewind:${id}`;
const pendingKey = (id: string) => `talk:rewind:pending:${id}`;
function load(name: string) {
  const value = localStorage.getItem(name);
  return value === null ? undefined : backup.parse(JSON.parse(value));
}

function hasLocalChanges(current: Input, record: Backup) {
  if (current.documents.some((d) => 'snapshot' in d && !d.saved)) return true;
  // 其他标签页也会收到分支变更，不能用共享备份覆盖本页独立编写的内容。
  return !!(
    (current.text || current.images.length || current.documents.length) &&
    current.text !== record.before.text &&
    current.text !== record.restoredText &&
    current.text !== record.edited?.text
  );
}
function previousDraft(record: Backup) {
  const edited = record.edited;
  return edited &&
    (edited.text !== record.restoredText ||
      edited.images.join() !== record.restoredImages.join() ||
      edited.documents.map((d) => d.id).join() !== record.restoredDocuments.map((d) => d.id).join())
    ? edited
    : record.before;
}
export function useComposer(id: string, windowKey: string, page?: Page) {
  const memory = useWindowMemory();
  // 对话路径共享，撤回的输入只交给发起窗口。旧版备份在首次恢复时认领。
  function ownBackup(name: string) {
    const record = load(name);
    if (!record || (record.windowKey && record.windowKey !== windowKey)) return;
    return record;
  }
  const [values, setValues] = useState<Record<string, Input>>(() =>
    memory?.data.draft ? { [id]: memory.data.draft } : {}
  );
  const [notice, setNotice] = useState('');
  const tracking = useRef<{ id: string; backup: Backup } | null>(null);
  const current = values[id] ?? blank;
  useLayoutEffect(() => {
    const draft = current.text || current.images.length || current.documents.length ? current : undefined;
    if (!memory || draft === memory.data.draft) return;
    memory.data.draft = draft;
    memory.changed();
  }, [current, memory]);
  const token = page?.recovery?.token;
  const leaf = page?.leafId;

  // 以服务端已提交的分支为准，HTTP 响应丢失或刷新后也能恢复。
  useLayoutEffect(() => {
    tracking.current = null;
    setNotice('');
    try {
      if (leaf === undefined) return;
      const pending = ownBackup(pendingKey(id));
      const active = ownBackup(key(id));
      if (!pending && !active) return;
      const record = pending && pending.token === token ? pending : active;
      if (record && hasLocalChanges(current, record)) return;
      if (record && record.token === token && page?.recovery) {
        const restored = record.edited ?? {
          text: record.restoredText,
          images: record.restoredImages,
          documents: record.restoredDocuments,
        };
        const owned = { ...record, windowKey };
        tracking.current = { id, backup: owned };
        setValues((prev) => ({ ...prev, [id]: restored }));
        if (record === pending || !record.windowKey) localStorage.setItem(key(id), JSON.stringify(owned));
        if (record === pending) localStorage.removeItem(pendingKey(id));
        history.replaceState({ ...history.state, talkRewind: id }, '');
      } else if (pending && pending.previousLeaf === leaf) {
        // 刷新时撤回请求可能仍在途中，等确认切换后再消费备份。
        setValues((prev) => (prev[id] ? prev : { ...prev, [id]: pending.before }));
      } else {
        if (record && leaf === record.previousLeaf) {
          const restored = previousDraft(record);
          setValues((prev) => ({ ...prev, [id]: restored }));
        }
        if (active) localStorage.removeItem(key(id));
        if (pending) localStorage.removeItem(pendingKey(id));
        if (history.state?.talkRewind === id) history.replaceState({ ...history.state, talkRewind: undefined }, '');
      }
    } catch (error) {
      setNotice(`无法恢复撤回前的输入：${describe(error)}`);
    }
  }, [id, leaf, token]);

  function change(next: Input) {
    setValues((prev) => ({ ...prev, [id]: next }));
    const tracked = tracking.current;
    if (tracked?.id !== id) return;
    try {
      if (load(key(id))?.token !== tracked.backup.token) return;
      localStorage.setItem(key(id), JSON.stringify({ ...tracked.backup, edited: input.parse(next) }));
      setNotice('');
    } catch (error) {
      setNotice(`无法保存撤回后的修改：${describe(error)}`);
    }
  }
  async function prepareRewind(message: UserMessage, previousLeaf: string) {
    const before = {
      ...current,
      images: await storeImages(current.images),
      documents: await storeDocuments(current.documents),
    };
    const record: Backup = {
      windowKey,
      token: crypto.randomUUID(),
      previousLeaf,
      before,
      restoredText: [message.text, current.text].filter(Boolean).join('\n\n'),
      restoredImages: [...message.images, ...before.images],
      restoredDocuments: [...(message.documents ?? []), ...before.documents],
    };
    try {
      localStorage.setItem(pendingKey(id), JSON.stringify(record));
      history.replaceState({ ...history.state, talkRewind: id }, '');
    } catch (error) {
      throw new Error(`无法保存输入，未撤回消息：${describe(error)}`);
    }
    return record.token;
  }
  function rejectRewind(rejected: string) {
    try {
      if (load(pendingKey(id))?.token !== rejected) return;
      localStorage.removeItem(pendingKey(id));
      if (!token && history.state?.talkRewind === id)
        history.replaceState({ ...history.state, talkRewind: undefined }, '');
    } catch (error) {
      setNotice(`无法清理撤回备份：${describe(error)}`);
    }
  }
  function sent() {
    setValues((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (tracking.current?.id === id) tracking.current = null;
    if (!token) return;
    try {
      if (ownBackup(key(id))?.token === token) {
        localStorage.removeItem(key(id));
        if (history.state?.talkRewind === id) history.replaceState({ ...history.state, talkRewind: undefined }, '');
      }
    } catch (error) {
      setNotice(`无法清除已发送的输入备份：${describe(error)}`);
    }
  }
  async function addAttachments(files: File[], docs: DraftDocument[]) {
    if (docs.length + current.documents.length > attachmentLimit())
      throw new Error(`每条消息最多添加 ${attachmentLimit()} 份资料。`);
    if (files.length + current.images.length > maxImages) throw new Error(`每条消息最多添加 ${maxImages} 张图片。`);
    for (const file of files) {
      if (!isImageType(file.type)) throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片。');
      if (!file.size || file.size > maxImageBytes) throw new Error(`${file.name} 为空或超过 10 MB，请重新选择。`);
    }
    // 普通输入只在浏览器预览；需要持久化撤回备份时才提前保存原图。
    const added = token ? await storeImages(files) : files;
    const documents = token ? await storeDocuments(docs) : docs;
    change({ ...current, images: [...current.images, ...added], documents: [...current.documents, ...documents] });
  }
  function removeImage(index: number) {
    change({ ...current, images: current.images.filter((_, i) => i !== index) });
  }
  return {
    ...current,
    change: (text: string) => change({ ...current, text }),
    clearCommand(command: string) {
      setValues((prev) => (prev[id]?.text === command ? { ...prev, [id]: { ...prev[id], text: '' } } : prev));
    },
    moveTo(target: string) {
      setValues((prev) => {
        const next = { ...prev, [target]: prev[id] ?? blank };
        delete next[id];
        return next;
      });
    },
    addAttachments,
    removeDocument(index: number) {
      change({ ...current, documents: current.documents.filter((_, i) => i !== index) });
    },
    removeImage,
    prepareRewind,
    rejectRewind,
    sent,
    notice,
  };
}
