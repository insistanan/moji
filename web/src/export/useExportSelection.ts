import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { exportSelector } from './captureConversation.ts';

export function useExportSelection(main: HTMLElement | null, revision: object) {
  const [picked, setPicked] = useState<Set<HTMLElement>>();
  const selecting = !!picked;
  const held = useRef(false);
  useEffect(() => {
    if (!main) return;
    let timer: number | undefined;
    let x = 0,
      y = 0;
    function row(event: Event) {
      if (!(event.target instanceof Element)) return null;
      return (
        event.target.closest<HTMLElement>(exportSelector) ??
        event.target.closest('.question-wrap')?.querySelector<HTMLElement>('.question')
      );
    }
    function cancel() {
      window.clearTimeout(timer);
    }
    function down(e: PointerEvent) {
      cancel();
      held.current = false;
      if (selecting || !e.isPrimary || e.pointerType !== 'touch') return;
      const item = row(e);
      if (
        !item ||
        !(e.target instanceof Element) ||
        e.target.closest('a,input,label,button:not(.artwork,.source-summary),summary')
      )
        return;
      x = e.clientX;
      y = e.clientY;
      timer = window.setTimeout(() => {
        if (!item.isConnected) return;
        held.current = true;
        window.getSelection()?.removeAllRanges();
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        setPicked(new Set([item]));
      }, 430);
    }
    function move(e: PointerEvent) {
      if (Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel();
    }
    function click(e: MouseEvent) {
      if (!selecting && !held.current) return;
      const item = row(e);
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      if (held.current) {
        held.current = false;
        return;
      }
      setPicked((previous) => {
        const next = new Set(previous);
        if (!next.delete(item)) next.add(item);
        return next;
      });
    }
    function context(e: MouseEvent) {
      if ((held.current || selecting) && row(e)) e.preventDefault();
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && selecting && !document.querySelector('dialog[open]')) setPicked(undefined);
    }
    main.addEventListener('pointerdown', down);
    main.addEventListener('pointermove', move);
    main.addEventListener('pointerup', cancel);
    main.addEventListener('pointercancel', cancel);
    main.addEventListener('contextmenu', context);
    main.addEventListener('click', click, true);
    document.addEventListener('keydown', escape);
    return () => {
      cancel();
      main.removeEventListener('pointerdown', down);
      main.removeEventListener('pointermove', move);
      main.removeEventListener('pointerup', cancel);
      main.removeEventListener('pointercancel', cancel);
      main.removeEventListener('contextmenu', context);
      main.removeEventListener('click', click, true);
      document.removeEventListener('keydown', escape);
    };
  }, [main, selecting]);

  useLayoutEffect(() => {
    if (!picked || !main) return;
    const rows = main.querySelectorAll<HTMLElement>(exportSelector);
    for (const row of rows) row.dataset.exportPicked = String(picked.has(row));
    if ([...picked].some((row) => !row.isConnected)) setPicked(new Set([...picked].filter((row) => row.isConnected)));
    return () => {
      for (const row of rows) delete row.dataset.exportPicked;
    };
  }, [main, picked, revision]);
  return { picked, setPicked };
}
