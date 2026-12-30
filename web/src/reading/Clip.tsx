import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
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
import type { Presentation } from '../../../shared/presentation.ts';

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
  code: ['代码', CodeXml],
  sources: ['来源', BookOpen],
};
interface ClipProps {
  kind: Kind;
  offset?: number;
  end?: number;
  source?: string;
  title?: string;
  keywords?: string;
  children: ReactNode;
  inline?: boolean;
}
export interface Entry extends ClipProps {
  id: string;
  node: HTMLElement;
}
export interface Card extends Entry {
  name: string;
  turn: number;
  search: string;
}
export type Register = (entry: Entry) => () => void;
export const AnswerContext = createContext<{ identity: string; live: boolean; raw?: string }>({ identity: '', live: false });
export const ObjectAction = createContext<((kind: Kind, source: string, title?: string) => ReactNode) | null>(null);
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
export function Clip({ kind, offset = 0, source: original, end, title, keywords, children, inline }: ClipProps) {
  const { identity, live, raw } = useContext(AnswerContext);
  const action = useContext(ObjectAction);
  const source = original ?? (end !== undefined ? raw?.slice(offset, end) : undefined);
  const register = useContext(RegisterContext);
  const ref = useRef<HTMLDivElement>(null);
  const id = `${identity}:${offset}`;
  useLayoutEffect(() => {
    if (!register || live || !ref.current) return;
    return register({ id, node: ref.current, kind, title, source, keywords, children, inline });
  }, [register, live, id, kind, title, source, keywords, children, inline]);
  if (!register) return <>{children}</>;
  const Tag = inline ? 'span' : 'div';
  return (
    <Tag ref={ref} className={`clip clip-${kind}`} data-clip={id} tabIndex={-1}>
      {children}
      {!live && <InlineActions id={id}>{source && action?.(kind,source,title)}</InlineActions>}
    </Tag>
  );
}
