import { useEffect, useState } from 'react';
import type { Page, PageEvent, ToolAccess } from '../../../shared/contracts.ts';
import { api, describe } from '../api.ts';
import { upgradeMessageKeys } from '../reading/messageKeys.ts';

export function usePage(id?: string) {
  const [page, setPage] = useState<Page>();
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [storageNotice, setStorageNotice] = useState('');
  useEffect(() => {
    setProblem('');
    setStorageNotice('');
    if (!id) return;
    const events = api.page(id);
    let frame = 0;
    let buffer = '';
    function flush() {
      const chunk = buffer;
      buffer = '';
      frame = 0;
      setPage((prev) => (prev && prev.id === id ? { ...prev, text: prev.text + chunk } : prev));
    }
    events.onerror = () =>
      setProblem(events.readyState === EventSource.CLOSED ? '无法连接到此对话。' : '连接中断，正在重连…');
    events.onmessage = (event) => {
      const msg: PageEvent = JSON.parse(event.data);
      if ('error' in msg) {
        setProblem(msg.error);
        events.close();
      } else if ('delta' in msg) {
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
        setPage(msg.page);
      }
    };
    return () => {
      cancelAnimationFrame(frame);
      events.close();
    };
  }, [id, attempt]);

  function updateAccess(access: ToolAccess) {
    setPage((prev) => (prev && prev.id === id ? { ...prev, access } : prev));
  }
  return {
    page: page?.id === id ? page : undefined,
    setPage,
    updateAccess,
    storageNotice,
    problem: id ? problem : '',
    retry: () => setAttempt((n) => n + 1),
  };
}
