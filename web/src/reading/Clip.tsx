import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  BookOpen,
  ChartBar,
  CheckCheck,
  CodeXml,
  Expand,
  Network,
  Sigma,
  GitCompareArrows,
  Image,
  Palette,
  Pin,
  Route,
  Table2,
  type LucideIcon,
} from 'lucide-react';
import type { Presentation } from '@shared/visual/content.ts';

export type Kind = Presentation['type'] | 'table' | 'image' | 'code' | 'sources' | 'formula' | 'diagram';
export const kinds: Record<Kind, [string, LucideIcon]> = {
  table: ['表格', Table2],
  formula: ['公式', Sigma],
  diagram: ['图解', Network],
  image: ['图片', Image],
  bars: ['条形图', ChartBar],
  metrics: ['指标', ChartBar],
  comparison: ['方案对比', GitCompareArrows],
  timeline: ['时间轴', Route],
  checklist: ['清单', CheckCheck],
  palette: ['色板', Palette],
  tree: ['知识树', Network],
  workflow: ['流程图', Route],
  facts: ['事实说明', BookOpen],
  code: ['代码', CodeXml],
  sources: ['来源', BookOpen],
};
const viewKey = (id: string) => `talk:view:${id}`;
function readViewPreference(id: string, initial?: string) {
  try {
    return { view: localStorage.getItem(viewKey(id)) ?? initial, notice: '' };
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return { view: initial, notice: '无法读取已保存的视图偏好。' };
  }
}

// 只在内存中关联已提交的块，不把 Markdown 写入 DOM 或原文导出的 HTML。
export const clipSources = new WeakMap<HTMLElement, string>();

type Media = import('@shared/media/images.ts').WebImage | import('./searchGroups.ts').SearchGroup;
interface ClipProps {
  kind: Kind;
  offset?: number;
  end?: number;
  source?: string;
  media?: Media;
  title?: string;
  keywords?: string;
  children: ReactNode;
  inline?: boolean;
}
export interface Entry extends ClipProps {
  id: string;
  node: HTMLElement;
}
export interface SavedCard {
  id: string;
  session: string;
  origin: string;
  name: string;
  kind: Kind;
  turn: number;
  content: string | Media;
}
export interface Card extends SavedCard {
  search: string;
  children?: ReactNode;
}
export type Register = (entry: Entry) => () => void;
export const AnswerContext = createContext<{
  identity: string;
  snapshotId?: string;
  live: boolean;
  raw?: string;
  materialView?: string;
}>({ identity: '', live: false });
const ViewContext = createContext<{ view?: string; save: (view: string) => void } | null>(null);

// 对照板独立渲染卡片内容，不回写正文的展示偏好。
export function useClipView<T extends string>(options: readonly T[]): [T, (next: T) => void] {
  const preference = useContext(ViewContext);
  const [local, setLocal] = useState<T>();
  const selected = preference ? preference.view : local;
  return [options.find((view) => view === selected) ?? options[0], preference ? preference.save : setLocal];
}

export const VisualFollowup = createContext<
  ((material: { title: string; body: string; category: string }) => void) | null
>(null);
export const ObjectAction = createContext<
  ((kind: Kind, source: string, title?: string, view?: string) => ReactNode) | null
>(null);
export const RegisterContext = createContext<Register | null>(null);
export const Controls = createContext<{
  pins: string[];
  toggle: (id: string) => void;
  preview: (id: string) => void;
} | null>(null);

export function Action({
  label,
  icon: Icon,
  onClick,
  pressed,
  disabled,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="clip-action"
      title={label}
      aria-label={label}
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <Icon />
    </button>
  );
}
export function PinButton({ id }: { id: string }) {
  const { pins, toggle } = useContext(Controls)!;
  const pinned = pins.includes(id);
  const label = pinned ? '已固定 · 点击取消固定' : '固定到对照板';
  return (
    <button
      type="button"
      className="clip-action pin-toggle"
      title={label}
      aria-label={pinned ? '取消固定' : '固定到对照板'}
      aria-pressed={pinned}
      onClick={() => toggle(id)}
    >
      <Pin aria-hidden="true" fill={pinned ? 'currentColor' : 'none'} />
    </button>
  );
}
function InlineActions({ id, children }: { id: string; children?: ReactNode }) {
  const { preview } = useContext(Controls)!;
  return (
    <span className="clip-actions">
      {children}
      <Action label="放大查看" icon={Expand} onClick={() => preview(id)} />
      <PinButton id={id} />
    </span>
  );
}

// 只登记正文中已经提交的内容。对照板和预览不在登记范围内。
export function Clip({
  kind,
  offset = 0,
  source: original,
  media,
  end,
  title,
  keywords,
  children,
  inline,
}: ClipProps) {
  const { identity, live, raw, materialView: materialDefault } = useContext(AnswerContext);
  const action = useContext(ObjectAction);
  const source = original ?? (end !== undefined ? raw?.slice(offset, end) : undefined);
  const register = useContext(RegisterContext);
  const ref = useRef<HTMLDivElement>(null);
  const id = `${identity}:${offset}`;
  const [{ view, notice }, setPreference] = useState(() => readViewPreference(id, materialDefault));
  useEffect(() => {
    setPreference(readViewPreference(id, materialDefault));
  }, [id, materialDefault]);
  const rememberView = (next: string) => {
    try {
      localStorage.setItem(viewKey(id), next);
      setPreference({ view: next, notice: '' });
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      setPreference({ view: next, notice: '无法保存视图偏好，本次切换仅在当前页面生效。' });
    }
  };
  useLayoutEffect(() => {
    if (!register || live || !ref.current) return;
    const node = ref.current;
    if (source && !inline && !['image', 'sources', 'formula'].includes(kind)) clipSources.set(node, source);
    const unregister = register({ id, node, kind, title, source, media, keywords, children, inline });
    return () => {
      clipSources.delete(node);
      unregister();
    };
  }, [register, live, id, kind, title, source, media, keywords, children, inline]);
  const Tag = inline ? 'span' : 'div';
  return (
    <ViewContext.Provider value={{ view, save: rememberView }}>
      {register ? (
        <Tag ref={ref} className={`clip clip-${kind}`} data-clip={id} tabIndex={-1}>
          {children}
          {!live && (
            <InlineActions id={id}>
              {source && action?.(kind, source, title, view)}
            </InlineActions>
          )}
        </Tag>
      ) : children}
      {notice && (kind === 'table' || kind === 'tree' || view) && (
        <small role="status" className="view-notice">{notice}</small>
      )}
    </ViewContext.Provider>
  );
}
