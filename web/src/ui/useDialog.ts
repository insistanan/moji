import { useLayoutEffect, useRef } from 'react';

export function useDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    if (matchMedia('(pointer: fine)').matches) {
      dialog.querySelector<HTMLElement>('[data-initial]')?.focus({ preventScroll: true });
    }
    return () => dialog.close();
  }, []);
  return ref;
}
