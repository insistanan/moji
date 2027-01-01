import { useEffect, useState } from 'react';
import type { Page, PageEvent } from '@shared/chat/events.ts';
import type { ToolAccess } from '@shared/chat/tools.ts';
import { describe, request } from '../api/index.ts';
import { upgradeMessageKeys } from '../reading/messageKeys.ts';

type Listener = (event: PageEvent) => void;
const subscriptions = new Map<string, Set<Listener>>();
let source: EventSource | undefined;
let connection: string | undefined;
const epochs = new Map<string, string>();
let version = 0;
let scheduled = false;
function notify(error: string) {
  subscriptions.forEach((set) => set.forEach((fn) => fn({ error })));
}
function reconnect() {
  source?.close();
  source = undefined;
  connection = undefined;
  if (!subscriptions.size) return;
  const events = new EventSource('/api/pages');
  source = events;
  events.onerror = () => {
    if (source !== events) return;
    connection = undefined;
    notify(events.readyState === EventSource.CLOSED ? '无法连接到对话。' : '连接中断，正在重连…');
  };
  events.onmessage = (e) => {
    if (source !== events) return;
    const msg: { connection: string } | { id: string; event: PageEvent; epoch: string } = JSON.parse(e.data);
    if ('connection' in msg) {
      connection = msg.connection;
      sync();
    } else if (epochs.get(msg.id) === msg.epoch) subscriptions.get(msg.id)?.forEach((fn) => fn(msg.event));
  };
}
function sync() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (!subscriptions.size || !source) return reconnect();
    if (!connection) return;
    const update = { connection, ids: [...epochs].map(([id, epoch]) => ({ id, epoch })), version: ++version };
    request('pages', update).catch((e) => {
      if (connection === update.connection && version === update.version) notify(describe(e));
    });
  });
}

// 温缓存只用于首屏绘制，发送与撤回必须等待新订阅的完整快照。
const recent = new Map<string, Page>();
function remember(page: Page) {
  recent.delete(page.id);
  recent.set(page.id, page);
  if (recent.size > 12) recent.delete(recent.keys().next().value!);
}
export function usePage(id?: string, visible = true, retain = false) {
  const [page, setPage] = useState<Page | undefined>(() => (id && visible ? recent.get(id) : undefined));
  const [syncing, setSyncing] = useState(!!id);
  const [problem, setProblem] = useState('');
  const [storageNotice, setStorageNotice] = useState('');
  useEffect(() => {
    setProblem('');
    setStorageNotice('');
    setSyncing(!!id);
    if (!visible && !retain) setPage(undefined);
    if (!id || !visible) return;
    const cached = recent.get(id);
    if (cached) setPage((prev) => (prev?.id === id ? prev : cached));
    let frame = 0;
    let buffer = '';
    function flush() {
      const chunk = buffer;
      buffer = '';
      frame = 0;
      setPage((prev) => (prev && prev.id === id ? { ...prev, text: prev.text + chunk } : prev));
    }
    function receive(msg: PageEvent) {
      if ('error' in msg) setProblem(msg.error);
      else if ('delta' in msg) {
        buffer += msg.delta;
        if (!frame) frame = requestAnimationFrame(flush);
      } else {
        cancelAnimationFrame(frame);
        frame = 0;
        buffer = '';
        if (msg.page.leafId) {
          try {
            upgradeMessageKeys(msg.page);
          } catch (e) {
            setStorageNotice(`无法迁移以前的固定卡片或清单进度：${describe(e)}`);
          }
        }
        setProblem('');
        remember(msg.page);
        setPage(msg.page);
        setSyncing(false);
      }
    }
    const listeners = subscriptions.get(id) ?? new Set<Listener>();
    if (!listeners.size) epochs.set(id, crypto.randomUUID());
    listeners.add(receive);
    subscriptions.set(id, listeners);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      listeners.delete(receive);
      if (!listeners.size) {
        subscriptions.delete(id);
        epochs.delete(id);
      }
      sync();
    };
  }, [id, visible, retain]);
  function updateAccess(access: ToolAccess) {
    setPage((prev) => (prev && prev.id === id ? { ...prev, access } : prev));
  }
  return {
    syncing,
    page: page?.id === id ? page : undefined,
    setPage,
    updateAccess,
    storageNotice,
    problem: id ? problem : '',
    retry: reconnect,
  };
}
