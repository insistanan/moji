import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { messageLabel, type Page } from '../../../shared/contracts.ts';

export function useReadingPosition(id?: string, parts?: Page['parts']) {
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [below, setBelow] = useState(false);
  const [current, setCurrent] = useState(0);
  const reduced = useReducedMotion();
  const questions = useMemo(() => parts?.flatMap((p) => (p.type === 'user' ? [messageLabel(p)] : [])) ?? [], [parts]);
  const behavior = reduced ? 'instant' : 'smooth';
  useLayoutEffect(() => {
    follow.current = true;
    setBelow(false);
    setCurrent(0);
  }, [id]);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    const rows = box.querySelectorAll<HTMLElement>('.question');
    const track = () => {
      const bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 4;
      follow.current = bottom;
      setBelow(!bottom);
      const line = box.getBoundingClientRect().top + 40;
      let index = rows.length - 1;
      if (!bottom) while (index > 0 && rows[index].getBoundingClientRect().top > line) index--;
      setCurrent(Math.max(index, 0));
    };
    const fit = () => {
      if (follow.current) box.scrollTop = box.scrollHeight;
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
  }, [id, questions.length]);
  function jump(index: number) {
    const row = scroll.current?.querySelectorAll<HTMLElement>('.question')[index];
    if (!row) return;
    follow.current = false;
    row.scrollIntoView({ behavior, block: 'start' });
    if (!reduced) row.animate([{ backgroundColor: '#c7deca' }, { backgroundColor: '#e8ede4' }], { duration: 900 });
  }
  function bottom(smooth = false) {
    follow.current = true;
    const box = scroll.current;
    if (box) box.scrollTo({ top: box.scrollHeight, behavior: smooth ? behavior : 'instant' });
  }
  return { scroll, questions, current, below, jump, bottom };
}
