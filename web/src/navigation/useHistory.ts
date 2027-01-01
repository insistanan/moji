import { useEffect, useState } from 'react';
import type { Conversation } from '@shared/chat/messages.ts';
import type { HistoryEvent } from '@shared/chat/events.ts';
import { useArchive } from './useArchive.ts';
import { api } from '../api/index.ts';

export function useHistory() {
  const [items, setItems] = useState<Conversation[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const events = api.history();
    events.onerror = () => setError(events.readyState === EventSource.CLOSED ? '无法读取对话列表。' : '正在重新连接…');
    events.onmessage = (event) => {
      const data: HistoryEvent = JSON.parse(event.data);
      setError('');
      if ('items' in data) setItems(data.items);
      else if ('removed' in data) setItems((prev) => prev?.filter((item) => item.id !== data.removed));
      else
        setItems((prev) => {
          const next = [...(prev ?? [])];
          const index = next.findIndex((item) => item.id === data.item.id);
          if (index < 0) next.unshift(data.item);
          else next[index] = data.item;
          return next.sort((a, b) => b.sentAt - a.sentAt);
        });
    };
    return () => events.close();
  }, [revision]);

  const archive = useArchive();
  return { items, error, archive, reload: () => setRevision((n) => n + 1) };
}
