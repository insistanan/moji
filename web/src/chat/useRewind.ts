import { useState, useLayoutEffect, type RefObject } from 'react';
import type { Page } from '@shared/chat/events.ts';
import { api, ApiError } from '../api/index.ts';
import type { RewindTarget } from './Conversation.tsx';
import type { useComposer } from './useComposer.ts';
import { useDraftAction } from './useDraftAction.ts';

export function useRewind(
  key: string,
  id: string | undefined,
  page: Page | undefined,
  composer: ReturnType<typeof useComposer>,
  disconnected: boolean,
  bottom: () => void,
  prompt: RefObject<HTMLTextAreaElement | null>
) {
  const [rewind, setRewind] = useState<RewindTarget>();
  const [switching, setSwitching] = useState<string | null>();
  const running = page?.run;
  const action = useDraftAction(key, switching !== undefined && switching === page?.leafId);
  const { busy, act } = action;
  useLayoutEffect(() => {
    if (switching === undefined || page?.leafId === undefined || switching === page.leafId) return;
    setSwitching(undefined);
    bottom();
    prompt.current?.focus({ preventScroll: true });
  }, [switching, page?.leafId]);
  function confirmRewind() {
    if (!id || !rewind || running || busy || disconnected) return;
    const { message, messageId, leafId } = rewind;
    setRewind(undefined);
    void act(async () => {
      const token = await composer.prepareRewind(message, leafId);
      try {
        await api.message(id, { action: 'rewind', messageId, leafId, token });
      } catch (err) {
        if (err instanceof ApiError && err.status < 500) composer.rejectRewind(token);
        throw err;
      }
      setSwitching(leafId);
    });
  }
  function undoRewind() {
    if (!id || !page?.recovery || page.leafId === undefined || running || busy) return;
    const { token } = page.recovery;
    const from = page.leafId;
    void act(async () => {
      await api.message(id, { action: 'undo', token });
      setSwitching(from);
    });
  }
  return { ...action, rewind, setRewind, confirmRewind, undoRewind };
}
