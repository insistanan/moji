import { useState, type Dispatch, type SetStateAction } from 'react';
import { arrange, box, type Pane } from '../workbench/Desktop.tsx';
import type { Material } from '../workbench/References.tsx';
import type { useSplit } from '../workbench/useSplit.ts';

export function useWindowClose({
  pane,
  split,
  setPanes,
  setQuotes,
  busy,
  hasDraft,
  generating,
}: {
  pane: Pane;
  split: ReturnType<typeof useSplit>;
  setPanes: Dispatch<SetStateAction<Pane[]>>;
  setQuotes: Dispatch<SetStateAction<Record<string, Material[]>>>;
  busy: boolean;
  hasDraft: boolean;
  generating: boolean;
}) {
  const { key } = pane;
  const central = pane.place === 'center';
  const [confirmClose, setConfirmClose] = useState(false);
  function close() {
    if (busy) return;
    if (hasDraft || pane.quote || generating) setConfirmClose(true);
    else discard();
  }
  function dismiss(keep: boolean) {
    const home = box('center');
    setPanes((all) => {
      if (!split.count) {
        const next = arrange(all, key, { place: 'rest', parked: true }, home);
        return keep ? next : next.filter((p) => p.key !== key);
      }
      const next = all
        .filter((p) => keep || p.key !== key)
        .map((p): Pane => {
          if (p.key === key) return { ...p, place: 'rest', parked: true };
          if (central && p.key === split.successor) return { ...p, place: 'center', parked: false };
          return p;
        });
      if (central && !split.successor) {
        const blank = next.find((p) => !p.id && !p.origin);
        if (!blank) return [...next, home];
        return next.map((p) => (p === blank ? { ...p, place: 'center' } : p));
      }
      return next;
    });
    split.remove(key);
  }
  function discard() {
    dismiss(false);
    setQuotes((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }
  return {
    confirmClose,
    close,
    discard,
    cancel: () => setConfirmClose(false),
    park: () => {
      setConfirmClose(false);
      dismiss(true);
    },
  };
}
