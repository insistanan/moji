import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Undo2 } from 'lucide-react';
import type { Recovery } from '../../../shared/contracts.ts';

export function UndoNotice({ recovery, disabled, undo }: { recovery: Recovery; disabled: boolean; undo: () => void }) {
  const [expired, setExpired] = useState(() => recovery.expiresAt <= Date.now());
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, recovery.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expired, recovery.expiresAt]);
  return (
    <AnimatePresence>
      {!expired && (
        <motion.div
          className="undo-notice"
          role="status"
          initial={{ opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 4 }}
          transition={{ duration: 0.18 }}
        >
          已撤回到所选消息
          <button disabled={disabled} onClick={undo}>
            <Undo2 />
            撤销撤回
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
