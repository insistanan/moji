import type { ReactNode } from 'react';
import { motion, useIsPresent } from 'motion/react';
import { X } from 'lucide-react';
import { useDialog } from './useDialog.ts';

interface DialogProps {
  children: ReactNode;
  close: () => void;
  name: string;
  variant?: 'welcome' | 'export-sheet';
}
export function Dialog({ children, close, name, variant }: DialogProps) {
  const ref = useDialog();
  const present = useIsPresent();
  return (
    <motion.dialog
      ref={ref}
      className={variant}
      data-leaving={!present}
      aria-label={name}
      onCancel={(e) => {
        e.preventDefault();
        if (present) close();
      }}
      onClick={(e) => {
        if (present && e.target === ref.current) close();
      }}
      initial={{ opacity: 0, y: 14, scale: 0.982 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 8, scale: 0.988 }}
      transition={{ duration: present ? 0.32 : 0.19, ease: [0.2, 0.8, 0.2, 1] }}
    >
      <section className="sheet" inert={!present}>
        <button className="icon close" aria-label="关闭" onClick={close}>
          <X />
        </button>
        {children}
      </section>
    </motion.dialog>
  );
}
