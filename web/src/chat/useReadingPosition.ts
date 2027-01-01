import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { messageLabel } from '@shared/chat/messages.ts';
import type { Page } from '@shared/chat/events.ts';

type Marker = { message?: string; index: number; offset: number };
const positions = new Map<string, Marker>();
export function useReadingPosition(id?: string, parts?: Page['parts'], place?: string) {
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<Marker | null>(null);
  const [below, setBelow] = useState(false);
  const [current, setCurrent] = useState(0);
  const reduced = useReducedMotion();
  const questions = useMemo(() => parts?.flatMap((p) => (p.type === 'user' ? [messageLabel(p)] : [])) ?? [], [parts]);
  const behavior = reduced ? 'instant' : 'smooth';
  useLayoutEffect(() => {
    anchor.current = (id && positions.get(id)) || null;
    follow.current = !anchor.current;
    setBelow(false);
    setCurrent(0);
  }, [id]);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    const rows = box.querySelectorAll<HTMLElement>('.question');
    const track = () => {
      if (!box.clientHeight || !rows.length) return;
      const bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
      follow.current = bottom;
      setBelow(!bottom);
      const line = box.getBoundingClientRect().top + 40;
      let index = rows.length - 1;
      if (!bottom) while (index > 0 && rows[index].getBoundingClientRect().top > line) index--;
      const row = rows[index];
      anchor.current =
        !bottom && row
          ? {
              message: row.closest<HTMLElement>('[data-message]')?.dataset.message,
              index,
              offset: row.getBoundingClientRect().top - line,
            }
          : null;
      if (id) {
        if (anchor.current) positions.set(id, anchor.current);
        else positions.delete(id);
      }
      setCurrent(Math.max(index, 0));
    };
    const fit = () => {
      if (!box.clientHeight) return;
      if (follow.current) box.scrollTop = box.scrollHeight;
      else if (anchor.current && rows[anchor.current.index]) {
        const { index, offset, message } = anchor.current;
        const row = rows[index];
        if (message && row.closest<HTMLElement>('[data-message]')?.dataset.message !== message) {
          box.scrollTop = box.scrollHeight;
          track();
          return;
        }
        box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - 40 - offset;
      }
      track();
    };
    const observer = new ResizeObserver(fit);
    observer.observe(box.firstElementChild!);
    observer.observe(box);
    box.addEventListener('scroll', track, { passive: true });
    fit();
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', track);
    };
  }, [id, parts, place]);
  function jump(index: number) {
    const box = scroll.current;
    const row = box?.querySelectorAll<HTMLElement>('.question')[index];
    if (!box || !row) return;
    follow.current = false;
    const top = box.scrollTop + row.getBoundingClientRect().top - box.getBoundingClientRect().top - 24;
    box.scrollTo({ top, behavior });
    if (!reduced) row.animate([{ backgroundColor: '#c7deca' }, { backgroundColor: '#e8ede4' }], { duration: 900 });
  }
  function bottom(smooth = false) {
    follow.current = true;
    const box = scroll.current;
    if (box) box.scrollTo({ top: box.scrollHeight, behavior: smooth ? behavior : 'instant' });
  }
  return { scroll, questions, current, below, jump, bottom };
}
