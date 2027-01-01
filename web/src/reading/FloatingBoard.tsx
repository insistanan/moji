import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
import { ChevronDown, Crosshair, Expand, GripVertical, LayoutGrid, Lock, LockOpen, Maximize2, Minus, Plus, X } from 'lucide-react';
import { z } from 'zod';
import { useRemembered } from '../workbench/windowMemory.tsx';
import { Action, Controls, PinButton, kinds, type Card } from './Clip.tsx';

const frame = z.object({
  x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
  locked: z.boolean().optional(), folded: z.boolean().optional(),
});
const layout = z.object({ frames: z.record(z.string(), frame), order: z.array(z.string()) });
type Frame = z.infer<typeof frame>;
type Layout = z.infer<typeof layout>;
type Bounds = Pick<Frame, 'width' | 'height'>;
const bar = 'toolbar';
const gap = 12;
const top = 58;
const minWidth = 292;
const minHeight = 156;

function restore(key: string) {
  const empty: Layout = { frames: {}, order: [] };
  try {
    const saved = localStorage.getItem(key);
    return { value: saved ? layout.parse(JSON.parse(saved)) : empty, notice: '' };
  } catch {
    return { value: empty, notice: '无法恢复浮窗位置，已保留固定的卡片。' };
  }
}

function fit(frame: Frame, bounds: Bounds, toolbar = false): Frame {
  const width = Math.min(bounds.width, Math.max(minWidth, frame.width));
  const height = Math.min(bounds.height, Math.max(toolbar ? 44 : minHeight, frame.height));
  const visibleHeight = frame.folded ? 52 : height;
  return {
    ...frame, width, height,
    x: Math.max(0, Math.min(bounds.width - width, frame.x)),
    y: Math.max(0, Math.min(bounds.height - visibleHeight, frame.y)),
  };
}

// 首张靠右，后续向左、向下排列。空间不足时错开标题栏，仍可从工具条切换。
function placement(index: number, bounds: Bounds, count?: number): Frame {
  const room = bounds.height - top;
  const cols = Math.min(count ?? 2, Math.max(1, Math.floor((bounds.width + gap) / (minWidth + gap))), 3);
  const rows = Math.min(count ? Math.ceil(count / cols) : 2, Math.max(1, Math.floor((room + gap) / (minHeight + gap))));
  const cellWidth = (bounds.width + gap) / cols - gap;
  const cellHeight = (room + gap) / rows - gap;
  const width = count ? cellWidth : Math.min(470, cellWidth, bounds.width * .88);
  const height = count ? cellHeight : Math.min(360, cellHeight, room * .44);
  const offset = Math.floor(index / (cols * rows)) % 5;
  const column = index % cols;
  const x = count ? column * (width + gap) : bounds.width - width - column * (width + gap);
  const y = top + (Math.floor(index / cols) % rows) * (height + gap);
  return fit({ x: x - offset * 12, y: y + offset * 30, width, height }, bounds);
}

function useBounds() {
  const layer = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<Bounds>();
  useLayoutEffect(() => {
    const node = layer.current!;
    const dock = document.querySelector<HTMLElement>('.canvas[data-active] [data-place=center] .studio .dock');
    function measure() {
      const width = node.clientWidth;
      const height = node.clientHeight - (dock?.offsetHeight ?? 0);
      if (width > 0 && height > 0) setBounds({ width, height });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (dock) observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  return { layer, bounds };
}

type PaneProps = {
  frame: Frame;
  bounds: Bounds;
  label: string;
  depth: number;
  raise: () => void;
  save: (frame: Frame) => void;
  toolbar?: boolean;
  title?: ReactNode;
  actions: ReactNode;
  children?: ReactNode;
};

function Pane({ frame, bounds, depth, label, raise, save, toolbar, title, actions, children }: PaneProps) {
  const present = useIsPresent();
  const drag = useRef<{ id: number; startX: number; startY: number; origin: Frame; resize: boolean } | null>(null);
  const [draft, setDraft] = useState<Frame>();
  const box = fit(draft ?? frame, bounds, toolbar);
  const fixed = !!box.locked;
  function adjust(origin: Frame, dx: number, dy: number, resize: boolean) {
    if (!resize) return fit({ ...origin, x: origin.x + dx, y: origin.y + dy }, bounds, toolbar);
    return fit({
      ...origin, width: Math.min(bounds.width - origin.x, origin.width + dx),
      height: Math.min(bounds.height - origin.y, origin.height + dy),
    }, bounds);
  }
  function handle(resize: boolean) {
    const hint = resize ? '调整大小' : '移动';
    return {
      tabIndex: fixed ? -1 : 0,
      title: fixed ? '位置已锁定' : `${hint} · 拖动或使用方向键`,
      'aria-label': `${hint}：${label}`,
      onPointerDown(e: PointerEvent<HTMLDivElement>) {
        if (fixed || !e.isPrimary || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, startX: e.clientX, startY: e.clientY, origin: box, resize };
      },
      onPointerMove(e: PointerEvent<HTMLDivElement>) {
        const d = drag.current;
        if (d?.id === e.pointerId) setDraft(adjust(d.origin, e.clientX - d.startX, e.clientY - d.startY, d.resize));
      },
      onPointerUp(e: PointerEvent<HTMLDivElement>) {
        const d = drag.current;
        if (d?.id !== e.pointerId) return;
        drag.current = null;
        setDraft(undefined);
        if (e.clientX !== d.startX || e.clientY !== d.startY) {
          save(adjust(d.origin, e.clientX - d.startX, e.clientY - d.startY, d.resize));
        }
      },
      onLostPointerCapture(e: PointerEvent<HTMLDivElement>) {
        if (drag.current?.id !== e.pointerId) return;
        drag.current = null;
        setDraft(undefined);
      },
      onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
        if (fixed || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const step = e.shiftKey ? 40 : 8;
        save(adjust(box, e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0,
          e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0, resize));
      },
    };
  }
  return (
    <motion.section
      className={toolbar ? 'float-pane float-bar' : 'float-pane desk-card'}
      aria-label={label} inert={!present} data-locked={fixed} data-moving={!!draft}
      style={{ left: box.x, top: box.y, width: box.width, height: box.folded ? 52 : box.height, zIndex: depth }}
      initial={{ opacity: 0, y: 6, scale: .985 }} animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 4, scale: .985 }} transition={{ duration: .18 }}
      onPointerDownCapture={raise} onFocusCapture={raise}
    >
      <div className="float-head">
        <div className="float-grip" {...handle(false)}><GripVertical />{title}</div>
        {actions}
      </div>
      {!box.folded && children}
      {!toolbar && !fixed && !box.folded && <div className="float-size" {...handle(true)} />}
    </motion.section>
  );
}

type Props = {
  session: string;
  pinned: Card[];
  locate: (card: Card) => void;
  library: () => void;
  overview: () => void;
  close: () => void;
  body: (card: Card) => ReactNode;
};

export function FloatingBoard({ session, pinned, locate, library, overview, close, body }: Props) {
  const key = `talk:floating:${session}`;
  const [initial] = useState(() => restore(key));
  const [{ value, notice }, setLayout] = useRemembered('floatingLayout', initial);
  const { frames, order } = value;
  const { preview, pins } = useContext(Controls)!;
  const { layer, bounds } = useBounds();
  const present = useIsPresent();
  const ids = pinned.map(card => card.id);
  const stack = [...order.filter(id => ids.includes(id)), ...ids.filter(id => !order.includes(id))];
  function commit(changes: Record<string, Frame>, front?: string) {
    const next = {
      frames: Object.fromEntries(Object.entries({ ...frames, ...changes }).filter(([id]) => id === bar || pins.includes(id))),
      order: front ? [...stack.filter(id => id !== front), front] : stack,
    };
    // 旧版对话级布局仅用作初始值，后续调整随当前窗口独立保存。
    setLayout({ value: next, notice: '' });
  }
  function tile() {
    if (!bounds) return;
    const slots = ids.map((_, i) => placement(i, bounds, ids.length));
    const occupied = ids.filter(id => frames[id]?.locked).map(id => fit(frames[id], bounds));
    const next: Record<string, Frame> = { [bar]: { x: bounds.width - 326, y: 0, width: 326, height: 44 } };
    function overlap(slot: Frame) {
      return occupied.reduce((area, item) => {
        const w = Math.min(slot.x + slot.width, item.x + item.width) - Math.max(slot.x, item.x);
        const h = Math.min(slot.y + slot.height, item.y + (item.folded ? 52 : item.height)) - Math.max(slot.y, item.y);
        return area + Math.max(0, w) * Math.max(0, h);
      }, 0);
    }
    for (const id of ids) {
      if (frames[id]?.locked) continue;
      const best = slots.reduce((a, b) => overlap(a) <= overlap(b) ? a : b);
      next[id] = best;
      slots.splice(slots.indexOf(best), 1);
      occupied.push(best);
    }
    commit(next);
  }
  function focusCard(id: string) {
    layer.current?.querySelectorAll<HTMLElement>('.desk-card .float-grip')[ids.indexOf(id)]?.focus({ preventScroll: true });
    if (frames[id]?.folded) commit({ [id]: { ...frames[id], folded: false } }, id);
  }
  // 优先保留工具栏的拖放位置，避开卡片标题栏上的固定、锁定和折叠按钮。
  function toolbarFrame(area: Bounds) {
    const preferred = fit(frames[bar] ?? { x: area.width - 326, y: 0, width: 326, height: 44 }, area, true);
    const cards = ids.map((id, i) => fit(frames[id] ?? placement(i, area), area));
    const candidates = [preferred, ...cards.flatMap(card => [
      { ...preferred, x: card.x + card.width - 178 - preferred.width },
      { ...preferred, x: card.x + card.width + 8 },
      { ...preferred, y: card.y - preferred.height - 8 },
      { ...preferred, y: card.y + 58 },
    ])];
    const distance = (p: Frame) => Math.hypot(p.x - preferred.x, p.y - preferred.y);
    return candidates.filter(p => p.x >= 0 && p.y >= 0 && p.x + p.width <= area.width && p.y + p.height <= area.height &&
      cards.every(card => p.y >= card.y + 54 || p.y + p.height <= card.y - 4 ||
        p.x >= card.x + card.width + 4 || p.x + p.width <= card.x + card.width - 174)
    ).sort((a, b) => distance(a) - distance(b))[0] ?? preferred;
  }
  return (
    <motion.div className="float-layer" ref={layer} inert={!present} role="region" aria-label="对照板"
      initial={false} exit={{ opacity: 0 }} transition={{ duration: .15 }}>
      {bounds && <>
        <Pane toolbar bounds={bounds} label="对照板工具栏" depth={pinned.length + 1}
          frame={toolbarFrame(bounds)}
          raise={() => {}} save={frame => commit({ [bar]: frame })}
          actions={<>
            {pinned.length ? <label className="float-list">对照板 · {pinned.length}<ChevronDown />
              <select aria-label="切换对照卡片" value="" onChange={e => focusCard(e.target.value)}>
                <option value="" disabled>选择卡片</option>
                {pinned.map((card, i) => <option key={card.id} value={card.id}>{i + 1}. {card.name}</option>)}
              </select>
            </label> : <button className="float-add" onClick={library}>从内容库添加</button>}
            <Action label="添加对照卡片" icon={Plus} onClick={library} />
            <Action label="平铺未锁定的卡片" icon={LayoutGrid} onClick={tile} disabled={!ids.some(id => !frames[id]?.locked)} />
            <Action label="展开对照总览" icon={Maximize2} onClick={overview} disabled={!ids.length} />
            <Action label="收起对照板" icon={X} onClick={close} />
          </>}
        />
        <AnimatePresence>
          {pinned.map((card, index) => {
            const { id, name, turn } = card;
            const frame = frames[id] ?? placement(index, bounds);
            const [kind, Icon] = kinds[card.kind];
            const save = (next: Frame) => commit({ [id]: next }, id);
            return (
              <Pane key={id} bounds={bounds} frame={frame} depth={stack.indexOf(id) + 1} label={name}
                raise={() => { if (stack.at(-1) !== id) commit({}, id); }} save={save}
                title={<><Icon /><strong title={name}>{name}</strong></>}
                actions={<>
                  <Action icon={Crosshair} label="定位原文" onClick={() => locate(card)} />
                  <Action icon={Expand} label="放大查看" onClick={() => preview(id)} />
                  <Action icon={frame.locked ? Lock : LockOpen} label={frame.locked ? '解锁位置' : '锁定位置'}
                    pressed={!!frame.locked} onClick={() => save({ ...frame, locked: !frame.locked })} />
                  <Action icon={frame.folded ? ChevronDown : Minus} label={frame.folded ? '展开卡片' : '折叠卡片'}
                    onClick={() => save({ ...frame, folded: !frame.folded })} />
                  <PinButton id={id} />
                </>}>
                <div className="float-content" aria-label={`第 ${turn} 轮 · ${kind}`}>{body(card)}</div>
              </Pane>
            );
          })}
        </AnimatePresence>
      </>}
      {notice && <div role="alert" className="desk-warning">{notice}</div>}
    </motion.div>
  );
}
