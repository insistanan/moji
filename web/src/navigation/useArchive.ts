import { useEffect, useState } from 'react';
import type { Conversation } from '../../../shared/contracts.ts';

const archivePrefix = 'talk:archive:';

export function useArchive() {
  const [archived, setArchived] = useState(new Map<string, number>());
  const [archiveError, setArchiveError] = useState('');
  useEffect(() => {
    function read() {
      try {
        const saved = new Map<string, number>();
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(archivePrefix)) continue;
          const time = Number(localStorage.getItem(key));
          if (!Number.isSafeInteger(time) || time <= 0) throw new Error('归档时间无效');
          saved.set(key.slice(archivePrefix.length), time);
        }
        setArchived(saved);
        setArchiveError('');
      } catch {
        setArchiveError('无法读取此浏览器的归档记录。');
      }
    }
    function sync(event: StorageEvent) {
      if (event.key === null || event.key.startsWith(archivePrefix)) read();
    }
    read();
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  // 归档到最后发送的这一轮；继续对话时自动回到最近列表，不隐藏正在运行的任务。
  function isArchived(item: Conversation) {
    return item.status === 'idle' && archived.get(item.id) === item.sentAt;
  }
  function archive(item: Conversation, save: boolean) {
    const key = archivePrefix + item.id;
    try {
      if (save) localStorage.setItem(key, String(item.sentAt));
      else localStorage.removeItem(key);
    } catch {
      setArchiveError('归档状态未保存，请检查浏览器的网站存储权限。');
      return false;
    }
    setArchiveError('');
    setArchived((previous) => {
      const next = new Map(previous);
      if (save) next.set(item.id, item.sentAt);
      else next.delete(item.id);
      return next;
    });
    return true;
  }
  return { archive, isArchived, archiveError };
}
