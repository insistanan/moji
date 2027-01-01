import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import type { useArchive } from '../navigation/useArchive.ts';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  Columns2,
  GripVertical,
  Maximize2,
  Minus,
  PanelsTopLeft,
  Pencil,
  X,
  CornerUpLeft,
} from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Conversation } from '@shared/chat/messages.ts';
import { request, describe } from '../api/index.ts';

export type Branch = { session: string; parent: string; node: string; boundary: string };
export type Place = 'center' | 'right' | 'left' | 'float' | 'rest';
export type Box = {
  key: string;
  place: Place;
  tile?: number;
  detached?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  order: number;
};
export type Pane = Box & {
  id?: string;
  parked?: boolean;
  dirty?: boolean;
  pending?: boolean;
  origin?: { parent: string; node: string };
  question?: string;
  quote?: string;
  model?: ChatChoice;
  locate?: string;
};
export type Index = { questions: string[]; current: number; jump: (i: number) => void };
export function arrange(panes: Pane[], key: string, patch: Partial<Pane>, blank?: Pane): Pane[] {
  const pane = panes.find((p) => p.key === key);
  if (!pane) return panes;
  const dest = patch.place;
  if (!dest || dest === pane.place) return panes.map((p) => (p === pane ? { ...p, ...patch } : p));
  const center = panes.find((p) => p.place === 'center')!;
  const alternate = panes.filter((p) => p !== center && (p.id || p.origin)).sort((a, b) => b.order - a.order)[0];
  if (pane === center && !alternate) {
    const home = panes.find((p) => p !== pane && !p.id && !p.origin);
    const next = home ?? blank;
    if (!next) return panes;
    return [
      ...panes.filter((p) => p !== home).map((p) => (p === pane ? { ...p, ...patch } : p)),
      { ...next, place: 'center' },
    ];
  }
  const promoted = dest === 'center' ? pane : pane === center ? alternate : undefined;
  const swap = (p: Pane, slot: Pane): Pane => ({
    ...p,
    place: slot.place,
    width: slot.width,
    height: slot.height,
    x: slot.x,
    y: slot.y,
    order: Date.now(),
  });
  const mobile = matchMedia('(max-width: 900px)').matches;
  const moving = pane;
  function placePane(p: Pane): Pane {
    if (p === moving) return { ...p, ...patch, parked: dest === 'rest', order: Date.now() };
    if (dest === 'center' && p === center && !p.id && !p.origin) return { ...p, place: 'rest' };
    if (p === promoted) return { ...swap(p, center), parked: false };
    if (dest === 'center' && p === center)
      return moving.place === 'rest' || mobile ? { ...p, place: 'rest', parked: true } : swap(p, moving);
    if (mobile && dest === 'center' && p.place !== 'rest') return { ...p, place: 'rest', parked: true };
    if (mobile && (dest === 'left' || dest === 'right') && p.place === dest)
      return { ...p, place: 'rest', parked: true };
    return p;
  }
  return panes.map(placePane);
}

export function box(place: Place, n = 0): Box {
  return {
    key: crypto.randomUUID(),
    place,
    x: Math.max(8, innerWidth * 0.37 - 100 + (n % 4) * 24),
    y: 22 + (n % 5) * 30,
    width: 468,
    height: 510,
    order: Date.now(),
  };
}
export type Open = (id?: string, place?: Place, locate?: string) => void;
export type Move = (key: string, change: Partial<Box>) => void;

function useFrameDrag(pane: Box, move: Move, availableCenter: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<Place>();
  const { place, key } = pane;
  const central = place === 'center';
  const tiled = pane.tile !== undefined;
  const dragged = useRef(false);
  const latestMove = useRef(move);
  useLayoutEffect(() => {
    latestMove.current = move;
  }, [move]);

  function startSplitDrag(e: PointerEvent<HTMLElement>) {
    if (e.button !== 0 || !e.isPrimary) return;
    const target = e.target as HTMLElement;
    if (target.closest('.branch-pop, button:not(.pane-grip, .branch-title), input')) return;
    const grip = target.closest<HTMLElement>('button') ?? e.currentTarget;
    const node = root.current!;
    const canvas = node.closest<HTMLElement>('.canvas')!;
    const bounds = canvas.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const width = Math.min(bounds.width, tiled ? Math.min(560, Math.max(330, rect.width * 0.78)) : rect.width);
    const height = Math.min(bounds.height, tiled ? Math.min(520, Math.max(290, rect.height * 0.85)) : rect.height);
    const offsetX = Math.min(width - 28, startX - rect.left);
    const offsetY = startY - rect.top;
    let next: Partial<Box> | undefined;
    let vacancy: HTMLElement | null = null;
    dragged.current = false;
    grip.setPointerCapture(e.pointerId);
    function drag(event: globalThis.PointerEvent) {
      if (!next && Math.hypot(event.clientX - startX, event.clientY - startY) < 6) return;
      dragged.current = true;
      const left = Math.max(0, Math.min(bounds.width - width, event.clientX - bounds.left - offsetX));
      const top = Math.max(0, Math.min(bounds.height - height, event.clientY - bounds.top - offsetY));
      node.classList.add('lifting');
      node.style.width = `${width}px`;
      node.style.height = `${height}px`;
      node.style.translate = `${bounds.left + left - rect.left}px ${bounds.top + top - rect.top}px`;
      vacancy?.removeAttribute('data-over');
      vacancy = null;
      const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.split-empty');
      if (hit && canvas.contains(hit)) {
        const slot = hit.getBoundingClientRect();
        const distance = Math.hypot(
          event.clientX - slot.left - slot.width / 2,
          event.clientY - slot.top - slot.height / 2
        );
        if (distance <= 58) {
          vacancy = hit;
          vacancy.dataset.over = 'true';
        }
      }
      next = vacancy
        ? { tile: Number(vacancy.dataset.tile) }
        : {
            place: 'float',
            width,
            height,
            x: left + canvas.scrollLeft,
            y: top + canvas.scrollTop,
          };
    }
    function finish(event: globalThis.PointerEvent) {
      grip.removeEventListener('pointermove', drag);
      grip.removeEventListener('pointerup', finish);
      grip.removeEventListener('lostpointercapture', finish);
      vacancy?.removeAttribute('data-over');
      if (!next) return;
      node.style.removeProperty('translate');
      node.style.width = tiled ? '' : `${pane.width}px`;
      node.style.height = tiled ? '' : `${pane.height}px`;
      node.classList.remove('lifting');
      if (event.type === 'pointerup') latestMove.current(key, next);
    }
    grip.addEventListener('pointermove', drag);
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('lostpointercapture', finish);
  }
  function resizeFromCorner(node: HTMLElement, corner: 'nw' | 'se') {
    const area = node.closest<HTMLElement>('.canvas')!;
    const bounds = area.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const left = rect.left - bounds.left + area.scrollLeft;
    const top = rect.top - bounds.top + area.scrollTop;
    const right = left + rect.width;
    const bottom = top + rect.height;
    return (dx: number, dy: number) => {
      const nw = corner === 'nw';
      const maxWidth = nw ? right : area.clientWidth - (left - area.scrollLeft);
      const maxHeight = nw ? bottom : area.clientHeight - (top - area.scrollTop);
      const width = Math.min(maxWidth, area.clientWidth, Math.max(295, rect.width + (nw ? -dx : dx)));
      const height = Math.min(maxHeight, area.clientHeight, Math.max(225, rect.height + (nw ? -dy : dy)));
      return { width, height, x: nw ? right - width : left, y: nw ? bottom - height : top };
    };
  }
  function resizeKey(e: React.KeyboardEvent<HTMLButtonElement>, corner: 'nw' | 'se') {
    const dx = e.key === 'ArrowLeft' ? -24 : e.key === 'ArrowRight' ? 24 : 0;
    const dy = e.key === 'ArrowUp' ? -24 : e.key === 'ArrowDown' ? 24 : 0;
    if (!dx && !dy) return;
    e.preventDefault();
    if (place === 'float' || pane.detached) move(key, resizeFromCorner(root.current!, corner)(dx, dy));
    else if (dx) move(key, { width: Math.max(295, pane.width + (place === 'right' ? -dx : dx)) });
  }
  function start(e: PointerEvent<HTMLButtonElement>, resize?: 'nw' | 'se') {
    if (e.button !== 0 || !e.isPrimary) return;
    const grip = e.currentTarget,
      node = root.current!;
    const area = node.closest<HTMLElement>('.canvas')!;
    const canvas = area.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const resizeBox = resize && (place === 'float' || pane.detached) ? resizeFromCorner(node, resize) : undefined;
    const { left, top, width, height } = node.style;
    const x = e.clientX,
      y = e.clientY;
    grip.setPointerCapture(e.pointerId);
    let next: Partial<Box> | undefined;
    const drag = (event: globalThis.PointerEvent) => {
      const dx = event.clientX - x,
        dy = event.clientY - y;
      if (!next && Math.hypot(dx, dy) < 5) return;
      if (resizeBox) {
        const box = resizeBox(dx, dy);
        next = box;
        node.style.width = `${box.width}px`;
        node.style.height = `${box.height}px`;
        node.style.left = `${box.x}px`;
        node.style.top = `${box.y}px`;
        return;
      }
      if (resize) {
        const width = Math.max(295, Math.min(canvas.width, rect.width + (place === 'right' ? -dx : dx)));
        next = { width };
        area.style.setProperty(`--${place}-size`, `${width}px`);
        return;
      }
      const cx = event.clientX - canvas.left,
        cy = event.clientY - canvas.top;
      const destination: Place =
        cy > canvas.height - 38 && !central
          ? 'rest'
          : cx < 56
            ? 'left'
            : cx > canvas.width - 56
              ? 'right'
              : availableCenter &&
                  !central &&
                  Math.abs(cx - canvas.width / 2) < 95 &&
                  Math.abs(cy - canvas.height / 2) < 95
                ? 'center'
                : 'float';
      setDrop(destination);
      next = { place: destination, x: Math.max(0, cx - Math.min(110, x - rect.left)), y: Math.max(0, cy - 20) };
      node.style.translate = `${dx}px ${dy}px`;
      node.classList.add('lifting');
    };
    const finish = (event: globalThis.PointerEvent) => {
      grip.removeEventListener('pointermove', drag);
      grip.removeEventListener('lostpointercapture', finish);
      grip.removeEventListener('pointerup', finish);
      node.style.translate = '';
      if (resize && !resizeBox && event.type !== 'pointerup')
        area.style.setProperty(`--${place}-size`, `${pane.width}px`);
      if (resizeBox) Object.assign(node.style, { left, top, width, height });
      node.classList.remove('lifting');
      setDrop(undefined);
      if (next && event.type === 'pointerup') latestMove.current(key, next);
    };
    grip.addEventListener('pointermove', drag);
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('lostpointercapture', finish);
  }
  return { root, drop, start, startSplitDrag, dragged, resizeKey };
}
type FrameProps = {
  availableCenter?: boolean;
  pane: Box;
  move: Move;
  controls?: ReactNode;
  title: ReactNode;
  children: ReactNode;
  close?: () => void;
  focus?: () => void;
};
function FrameHeader({
  title,
  controls,
  close,
  availableCenter,
  pane,
  move,
  drag,
}: Omit<FrameProps, 'children' | 'focus'> & { drag: ReturnType<typeof useFrameDrag> }) {
  const { start, startSplitDrag, dragged } = drag;
  const { place, key } = pane;
  const central = place === 'center';
  const tiled = pane.tile !== undefined;
  const floating = !tiled && (place === 'float' || !!pane.detached);
  const inSplit = tiled || !!pane.detached;
  const promote = () =>
    move(key, { place: !availableCenter ? (place === 'float' ? 'right' : 'float') : central ? 'float' : 'center' });
  function handleGripKey(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (inSplit) {
      if (e.key === 'Enter' && tiled) move(key, { place: 'float' });
      return;
    }
    if (e.key === 'Enter') promote();
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') move(key, { place: e.key === 'ArrowLeft' ? 'left' : 'right' });
  }
  return (
    <div
      className="pane-head"
      onPointerDown={inSplit ? startSplitDrag : undefined}
      onClickCapture={(e) => {
        if (dragged.current && e.detail && (e.target as Element).closest('.branch-title, .pane-grip')) {
          e.stopPropagation();
          dragged.current = false;
        }
      }}
    >
      <button
        className="pane-grip"
        title={inSplit ? '拖动窗口' : '拖动窗口 · 双击切换位置'}
        aria-label="移动窗口"
        onPointerDown={inSplit ? undefined : (e) => start(e)}
        onDoubleClick={inSplit ? undefined : promote}
        onKeyDown={handleGripKey}
      >
        <GripVertical />
      </button>
      <div className="pane-name">{title}</div>
      {controls}
      {availableCenter && !central && (
        <button title="设为主对话" aria-label="设为主对话" onClick={promote}>
          <Maximize2 />
        </button>
      )}
      {!central && !inSplit && (
        <button
          title={floating ? '停靠右侧' : '转为浮窗'}
          aria-label={floating ? '停靠右侧' : '转为浮窗'}
          onClick={() => move(key, { place: floating ? 'right' : 'float' })}
        >
          {floating ? <Columns2 /> : <PanelsTopLeft />}
        </button>
      )}
      {!central && (
        <button title="收起" aria-label="收起" onClick={() => move(key, { place: 'rest' })}>
          <Minus />
        </button>
      )}
      {close && (
        <button title="关闭" aria-label="关闭" onClick={close}>
          <X />
        </button>
      )}
    </div>
  );
}
// 拖动过程中不更改组件所在层级，放下时才交换布局槽位。
export function Frame({ availableCenter = true, pane, move, controls, title, children, close, focus }: FrameProps) {
  const drag = useFrameDrag(pane, move, availableCenter);
  const { root, drop, start } = drag;
  const reduced = useReducedMotion();
  const { place, key } = pane;
  const central = place === 'center';
  const layer = Math.max(0, 1000 + Math.floor(pane.order - performance.timeOrigin));
  const tiled = pane.tile !== undefined;
  const floating = !tiled && (place === 'float' || !!pane.detached);
  return (
    <>
      <motion.div
        ref={root}
        layout={place === 'rest' || floating ? false : 'position'}
        data-place={tiled ? 'tile' : pane.detached ? 'detached' : place}
        data-tile={pane.tile}
        data-pane={key}
        data-width={pane.width}
        className="work-pane"
        inert={place === 'rest'}
        initial={central || reduced ? false : { opacity: 0, x: floating ? 0 : 22, y: floating ? 12 : 0 }}
        animate={{ opacity: 1, x: 0, y: 0 }}
        transition={{ duration: reduced ? 0 : 0.22, ease: [0.2, 0.78, 0.2, 1] }}
        onPointerDownCapture={() => {
          focus?.();
          if (floating) move(key, { order: Date.now() });
        }}
        onFocusCapture={focus}
        style={
          floating
            ? {
                width: pane.width,
                height: pane.height,
                left: pane.detached ? pane.x : `clamp(0px, ${pane.x}px, 100% - min(100%, ${pane.width}px))`,
                top: pane.detached ? pane.y : `clamp(0px, ${pane.y}px, 100% - min(100%, ${pane.height}px))`,
                zIndex: 10 + layer,
              }
            : undefined
        }
      >
        {title && (
          <FrameHeader
            title={title}
            controls={controls}
            close={close}
            availableCenter={availableCenter}
            pane={pane}
            move={move}
            drag={drag}
          />
        )}
        {children}
        {floating && (
          <button
            type="button"
            className="pane-resize nw"
            aria-label="从左上角调整窗口大小"
            onPointerDown={(e) => start(e, 'nw')}
            onKeyDown={(e) => drag.resizeKey(e, 'nw')}
          />
        )}
        {(floating || place === 'left' || place === 'right') && (
          <button
            type="button"
            className="pane-resize"
            aria-label="调整窗口大小"
            onPointerDown={(e) => start(e, 'se')}
            onKeyDown={(e) => drag.resizeKey(e, 'se')}
          />
        )}
      </motion.div>
      {drop && drop !== 'float' && (
        <div className="drop-hint" data-drop={drop}>
          {{ center: '设为主对话', left: '靠左停放', right: '靠右停放', rest: '收起' }[drop]}
        </div>
      )}
    </>
  );
}

function branchRows(items: Conversation[], branches: Branch[], pane: Pane, expanded: boolean) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const links = new Map(branches.map((b) => [b.session, b]));
  const id = pane.id ?? pane.origin?.parent;
  let root = id;
  while (root && links.has(root)) root = links.get(root)!.parent;
  const rows: { item: Conversation; level: number }[] = [];
  function visit(key: string, level: number) {
    const item = byId.get(key);
    if (item) rows.push({ item, level });
    for (const b of branches) if (b.parent === key) visit(b.session, level + 1);
  }
  if (expanded && root) visit(root, 0);
  const label = pane.id ? (byId.get(pane.id)?.title ?? '探索路径') : '继续探索';
  return { links, rows, label };
}
export function BranchMenu({
  pane,
  branches,
  items,
  panes,
  open,
  unread,
  archive,
}: {
  archive: ReturnType<typeof useArchive>;
  pane: Pane;
  branches: Branch[];
  items: Conversation[];
  panes: Pane[];
  open: Open;
  unread: Set<string>;
}) {
  const [expanded, expand] = useState(false);
  const [editing, edit] = useState<string>();
  const [error, setError] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded) return;
    function dismiss(e: Event) {
      if (!ref.current?.contains(e.target as Node)) expand(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [expanded]);
  const { links, rows, label } = branchRows(items, branches, pane, expanded);
  return (
    <div
      ref={ref}
      className="branch-menu"
      onKeyDown={(e) => {
        if (e.key === 'Escape') expand(false);
      }}
    >
      <button className="branch-title" aria-expanded={expanded} title="探索路径" onClick={() => expand(!expanded)}>
        <span>{label}</span>
        <ChevronDown />
      </button>
      {expanded && (
        <div className="branch-pop">
          <small>探索路径</small>
          {rows.map(({ item, level }) => {
            const branch = links.get(item.id);
            const window = panes.find((p) => p.id === item.id);
            const position = window?.place;
            const location =
              position &&
              {
                center: '主对话',
                float: window.tile === undefined ? '浮窗' : '分屏',
                left: '左侧',
                right: '右侧',
                rest: '收起',
              }[position];
            const state =
              item.status === 'waiting'
                ? '待确认'
                : item.status === 'running'
                  ? '生成中'
                  : unread.has(item.id)
                    ? '新回复'
                    : location;
            return (
              <div key={item.id} className="branch-row" style={{ paddingLeft: Math.min(level * 13, 78) }}>
                {editing === item.id ? (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const title = new FormData(e.currentTarget).get('title');
                      try {
                        await request('rename', { id: item.id, title });
                        edit(undefined);
                        setError('');
                      } catch (err) {
                        setError(describe(err));
                      }
                    }}
                  >
                    <input
                      autoFocus
                      name="title"
                      defaultValue={item.title ?? ''}
                      maxLength={80}
                      required
                      aria-label="对话名称"
                    />
                    <button>保存</button>
                  </form>
                ) : (
                  <>
                    <button
                      className="tree-link"
                      aria-current={item.id === pane.id}
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData('application/x-moji-branch', item.id)}
                      onClick={() => {
                        expand(false);
                        open(item.id);
                      }}
                    >
                      <span>
                        {level ? '└ ' : ''}
                        {item.title}
                      </span>
                      <small>{state}</small>
                    </button>
                    {position !== 'center' && (
                      <button
                        title="设为主对话"
                        aria-label={`设为主对话：${item.title || '未命名对话'}`}
                        onClick={() => {
                          expand(false);
                          open(item.id, 'center');
                        }}
                      >
                        <Maximize2 />
                      </button>
                    )}
                    {branch && (
                      <button
                        title="定位分叉来源"
                        onClick={() => {
                          expand(false);
                          open(branch.parent, 'center', branch.node);
                        }}
                      >
                        <CornerUpLeft />
                      </button>
                    )}
                    <button
                      title="在浮窗打开"
                      onClick={() => {
                        expand(false);
                        open(item.id, 'float');
                      }}
                    >
                      <PanelsTopLeft />
                    </button>
                    {item.status === 'idle' && (
                      <button
                        title={archive.isArchived(item) ? '取消归档' : '归档'}
                        onClick={() => archive.archive(item, !archive.isArchived(item))}
                      >
                        {archive.isArchived(item) ? <ArchiveRestore /> : <Archive />}
                      </button>
                    )}
                    <button title="重命名" onClick={() => edit(item.id)}>
                      <Pencil />
                    </button>
                  </>
                )}
              </div>
            );
          })}
          {(error || archive.archiveError) && <p role="alert">{error || archive.archiveError}</p>}
        </div>
      )}
    </div>
  );
}

export function useSelection(main: HTMLElement | null) {
  const [selected, set] = useState<{ text: string; node?: string; x: number; y: number }>();
  useLayoutEffect(() => {
    if (!main) return;
    function check() {
      const s = window.getSelection();
      if (s?.anchorNode?.parentElement?.closest('.turn-extras') || s?.focusNode?.parentElement?.closest('.turn-extras'))
        return set(undefined);
      if (
        !s?.rangeCount ||
        s.isCollapsed ||
        !main!.contains(s.anchorNode) ||
        !main!.contains(s.focusNode) ||
        main!.closest('.studio:has(.export-bar)')
      )
        return set(undefined);
      const range = s.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const area = main!.closest('.work-pane')!.getBoundingClientRect();
      const node = range.endContainer.parentElement?.closest<HTMLElement>('[data-message]')?.dataset.message;
      const copy = range.cloneContents();
      copy
        .querySelectorAll('.turn-extras,button,.clip-actions,.question-actions,.plot-tools')
        .forEach((el) => el.remove());
      for (const line of copy.querySelectorAll('p,li,h1,h2,h3,h4,article,.question-wrap,tr,pre')) line.append('\n');
      const text = copy.textContent?.trim();
      set(
        text
          ? {
              text,
              node,
              x: Math.max(8, Math.min(rect.left - area.left, area.width - 290)),
              y: Math.max(40, rect.top - area.top - 48),
            }
          : undefined
      );
    }
    const clear = () => set(undefined);
    document.addEventListener('selectionchange', check);
    main.parentElement?.addEventListener('scroll', clear);
    return () => {
      document.removeEventListener('selectionchange', check);
      main.parentElement?.removeEventListener('scroll', clear);
    };
  }, [main]);
  return selected;
}
