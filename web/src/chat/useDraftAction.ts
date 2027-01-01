import { useState } from 'react';
import { describe } from '../api/index.ts';

// 切换对话不取消进行中的操作，结果只影响发起操作的草稿。
export function useDraftAction(key: string, switching: boolean) {
  const [actions, setActions] = useState<Record<string, { busy: boolean; error: string }>>({});
  const busy = switching || !!actions[key]?.busy;
  async function act(action: () => Promise<void>) {
    if (busy) return;
    setActions((prev) => ({ ...prev, [key]: { busy: true, error: '' } }));
    try {
      await action();
      setActions((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    } catch (error) {
      const message = describe(error);
      setActions((prev) => ({ ...prev, [key]: { busy: false, error: message } }));
    }
  }
  return { busy, act, error: actions[key]?.error };
}
