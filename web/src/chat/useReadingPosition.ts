import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { messageLabel } from '@shared/chat/messages.ts';
import type { Page } from '@shared/chat/events.ts';

import { useWindowMemory, type WindowData } from '../workbench/windowMemory.tsx';

type Marker = NonNullable<WindowData['reading']>;
// 按文档流查找阅读线附近的回答；上面即使盖着另一扇浮窗也能独立定位。
function markBlock(articles: NodeListOf<HTMLElement>, line: number, marker: Marker) {
  let lo = 0;
  let hi = articles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (articles[mid].getBoundingClientRect().bottom < line) lo = mid + 1;
    else hi = mid;
  }
  const article = articles[lo];
  if (!article || article.getBoundingClientRect().top > line) return;
  for (let i = 0; i < article.children.length; i++) {
    const child = article.children[i];
    if (child.classList.contains('copy-answer')) continue;
    const block = child.getBoundingClientRect();
    if (block.bottom < line || !block.height) continue;
    marker.answer = article.dataset.message;
    marker.block = i;
    marker.indent = block.top - line;
    break;
  }
}
export function useReadingPosition(
  id: string | undefined,
  parts: Page['parts'] | undefined,
  place: string,
  syncing: boolean
) {
  const memory = useWindowMemory();
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<Marker | null>(null);
  const [below, setBelow] = useState(false);
  const [current, setCurrent] = useState(0);
  const reduced = useReducedMotion();
  const questions = useMemo(() => parts?.flatMap((p) => (p.type === 'user' ? [messageLabel(p)] : [])) ?? [], [parts]);
  const behavior = reduced ? 'instant' : 'smooth';
  useLayoutEffect(() => {
    anchor.current = memory?.data.reading ?? null;
    follow.current = !anchor.current;
    setBelow(false);
    setCurrent(0);
  }, [id]);
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box || place === 'rest' || !parts?.length) return;
    const rows = box.querySelectorAll<HTMLElement>('.question');
    const articles = box.querySelectorAll<HTMLElement>('.answer[data-message]');
    // 缓存里可能还没有上次读到的消息，等待服务端快照时不要回写临时位置。
    let preview = syncing;
    const takeOver = () => {
      preview = false;
    };
    const track = () => {
      if (preview || !box.clientHeight || !rows.length) return;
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
      if (anchor.current) markBlock(articles, line, anchor.current);
      if (memory) {
        const prior = memory.data.reading;
        const next = anchor.current ?? undefined;
        if (
          prior?.message !== next?.message ||
          prior?.index !== next?.index ||
          prior?.offset !== next?.offset ||
          prior?.answer !== next?.answer ||
          prior?.block !== next?.block ||
          prior?.indent !== next?.indent
        ) {
          memory.data.reading = next;
          memory.changed();
        }
      }
      setCurrent(Math.max(index, 0));
    };
    const fit = () => {
      if (!box.clientHeight) return;
      if (follow.current) box.scrollTop = box.scrollHeight;
      else if (anchor.current) {
        const { index, offset, message, answer, block, indent } = anchor.current;
        const paragraph =
          answer && block !== undefined
            ? box.querySelector(`.answer[data-message="${CSS.escape(answer)}"]`)?.children[block]
            : undefined;
        const row = message ? box.querySelector(`[data-message="${CSS.escape(message)}"] .question`) : rows[index];
        const target = paragraph ?? row;
        if (!target) box.scrollTop = box.scrollHeight;
        else
          box.scrollTop +=
            target.getBoundingClientRect().top -
            box.getBoundingClientRect().top -
            40 -
            (paragraph && indent !== undefined ? indent : offset);
      }
      track();
    };
    const observer = new ResizeObserver(fit);
    observer.observe(box.firstElementChild!);
    observer.observe(box);
    box.addEventListener('scroll', track, { passive: true });
    const gestures = ['wheel', 'pointerdown', 'keydown'];
    if (preview) for (const name of gestures) box.addEventListener(name, takeOver, { passive: true });
    fit();
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', track);
      for (const name of gestures) box.removeEventListener(name, takeOver);
    };
  }, [id, parts, place, memory, syncing]);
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
