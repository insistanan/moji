import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Grid2X2, Plus } from 'lucide-react';
import type { useSplit } from './useSplit.ts';

type Split = ReturnType<typeof useSplit>;

// 缩略图与实际窗口共享网格，每个字母对应一个固定位置。
function layout(label: string, ...rows: string[]) {
  const width = rows[0].length;
  const height = rows.length;
  const style: CSSProperties = {
    gridTemplateAreas: rows.map((row) => `"${[...row].join(' ')}"`).join(' '),
    gridTemplateColumns: `repeat(${width}, minmax(0, 1fr))`,
    gridTemplateRows: `repeat(${height}, minmax(0, 1fr))`,
  };
  const canvasStyle: CSSProperties = {
    ...style,
    gridTemplateColumns: `repeat(${width}, minmax(${width === 6 ? 148 : 296}px, 1fr))`,
    gridTemplateRows: `repeat(${height}, minmax(${height === 6 ? 125 : 250}px, 1fr))`,
  };
  return { label, style, canvasStyle };
}

export const layouts: Record<number, ReturnType<typeof layout>[]> = {
  2: [layout('左右平分', 'ab'), layout('上下平分', 'a', 'b')],
  3: [
    layout('上二下一', 'ab', 'cc'),
    layout('上一下二', 'aa', 'bc'),
    layout('左一右二', 'ab', 'ac'),
    layout('左二右一', 'ab', 'cb'),
    layout('三列并排', 'abc'),
  ],
  4: [layout('四宫格', 'ab', 'cd'), layout('四列并排', 'abcd'), layout('四行平铺', 'a', 'b', 'c', 'd')],
  5: [
    layout('上三下二', 'aabbcc', 'dddeee'),
    layout('上二下三', 'aaabbb', 'ccddee'),
    layout('左三右二', 'ab', 'ab', 'cb', 'cd', 'ed', 'ed'),
    layout('左二右三', 'ab', 'ab', 'ac', 'dc', 'de', 'de'),
  ],
};

function usePopup() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const keyboard = useRef(false);
  const id = useId();
  function show(next: boolean, delay = 0) {
    window.clearTimeout(timer.current);
    if (delay) timer.current = window.setTimeout(() => setOpen(next), delay);
    else setOpen(next);
  }
  function dismiss() {
    show(false);
    if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
  }
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!;
    const menu = panel.current!;
    function position() {
      const rect = button.getBoundingClientRect();
      const left = rect.left + (rect.width - menu.offsetWidth) / 2;
      const below = rect.bottom + 6;
      const top = below + menu.offsetHeight <= innerHeight - 8 ? below : rect.top - menu.offsetHeight - 6;
      menu.style.left = `${Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, top)}px`;
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    if (keyboard.current) {
      const selected = menu.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      (selected ?? menu.querySelector('button'))?.focus({ preventScroll: true });
      keyboard.current = false;
    }
    function outside(event: Event) {
      const target = event.target as Node;
      if (!button.contains(target) && !menu.contains(target)) show(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') dismiss();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open]);
  return { id, trigger, panel, open, show, dismiss, keyboard };
}

export function SplitPicker({ split }: { split: Split }) {
  const { count, choices, currentLayout, selectLayout, exit } = split;
  const { id, trigger, panel, open, show, dismiss, keyboard } = usePopup();
  const touch = useRef(false);
  const [size, setSize] = useState<number>();
  const selectedSize = size && size <= split.maxSize ? size : choices;
  const options = layouts[selectedSize] ?? [];
  useEffect(() => {
    if (!open) setSize(undefined);
    if (choices < 2) show(false);
  }, [open, choices]);
  function layoutOptions() {
    return (
      <>
        <div className="split-caption">
          <span>分屏布局</span>
          {!!count && (
            <button
              type="button"
              onClick={() => {
                dismiss();
                exit();
              }}
            >
              退出分屏
            </button>
          )}
        </div>
        {split.maxSize > 2 && (
          <div className="split-sizes">
            {Array.from({ length: split.maxSize - 1 }, (_, i) => (
              <button type="button" key={i} aria-pressed={i + 2 === selectedSize} onClick={() => setSize(i + 2)}>
                {i + 2} 屏
              </button>
            ))}
          </div>
        )}
        <div
          className="split-options"
          style={{ gridTemplateColumns: `repeat(${options.length <= 2 || options.length === 4 ? 2 : 3}, 1fr)` }}
        >
          {options.map(({ label, style }, index) => (
            <button
              type="button"
              key={label}
              aria-pressed={count === selectedSize && currentLayout === index}
              onClick={() => {
                dismiss();
                selectLayout(index, selectedSize);
              }}
            >
              <span className="split-preview" aria-hidden="true" style={style}>
                {Array.from({ length: selectedSize }, (_, i) => (
                  <i key={i} data-tile={i} />
                ))}
              </span>
              {label}
            </button>
          ))}
        </div>
      </>
    );
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="split-toggle"
        title={choices < 2 ? '有其他分支时可分屏' : undefined}
        aria-label={count ? '退出分屏' : '分屏查看分支'}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-pressed={!!count}
        disabled={choices < 2}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse' && choices >= 2) show(true, 180);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse' && !panel.current?.contains(document.activeElement)) show(false, 200);
        }}
        onPointerDown={(e) => {
          touch.current = e.pointerType !== 'mouse';
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown') return;
          e.preventDefault();
          if (open) panel.current?.querySelector('button')?.focus();
          else {
            keyboard.current = true;
            show(true);
          }
        }}
        onClick={(e) => {
          if (e.detail && touch.current) return show(!open);
          dismiss();
          if (count) exit();
          else selectLayout();
        }}
      >
        <Grid2X2 />
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={id}
            className="split-picker"
            role="group"
            aria-label="分屏布局"
            onPointerEnter={() => show(true)}
            onPointerLeave={(e) => {
              if (e.pointerType === 'mouse' && !e.currentTarget.matches(':has(:focus-visible)')) show(false, 200);
            }}
          >
            {layoutOptions()}
          </div>,
          document.body
        )}
    </>
  );
}

export function EmptyTile({ split, tile }: { split: Split; tile: number }) {
  const { id, trigger, panel, open, show, keyboard } = usePopup();
  const [over, setOver] = useState(false);
  const [query, setQuery] = useState('');
  const matches = split.candidates.filter((c) => c.title.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div
      className="split-empty"
      data-tile={tile}
      data-over={over || undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('application/x-moji-branch')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        const session = e.dataTransfer.getData('application/x-moji-branch');
        if (!session) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        const candidate = split.candidates.find((c) => c.id === session);
        if (candidate) split.fill(tile, candidate);
      }}
    >
      {tile === 0 && !split.views.some((p) => p.place === 'center' && p.tile !== undefined) && (
        <div className="pane-head">
          <SplitPicker split={split} />
        </div>
      )}
      <button
        type="button"
        ref={trigger}
        className="split-add"
        title="添加对话"
        aria-label="添加对话"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(e) => {
          keyboard.current = e.detail === 0;
          setQuery('');
          show(!open);
        }}
      >
        <Plus />
      </button>
      {open &&
        createPortal(
          <div className="split-picker split-branches" ref={panel} id={id} role="group" aria-label="添加对话">
            <div className="split-caption">添加对话</div>
            {split.candidates.length > 6 && (
              <input
                type="search"
                aria-label="搜索分支"
                placeholder="搜索分支"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            {matches.map((candidate) => (
              <button key={candidate.key ?? candidate.id} type="button" onClick={() => split.fill(tile, candidate)}>
                <span>{candidate.title}</span>
                {candidate.state && <small>{candidate.state}</small>}
              </button>
            ))}
            {!matches.length && <p>{query ? '没有匹配的分支' : '暂无其他分支'}</p>}
          </div>,
          document.body
        )}
    </div>
  );
}
