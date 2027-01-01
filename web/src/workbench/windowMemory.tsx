import { createContext, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import type { Input } from '../chat/useComposer.ts';

export type WindowData = {
  draft?: Input;
  caret?: [number, number];
  reading?: { message?: string; index: number; offset: number; answer?: string; block?: number; indent?: number };
  view: Record<string, unknown>;
};
export type Memory = {
  windows: Map<string, WindowData>;
  desk?: WindowData;
  focused?: string;
  typing?: boolean;
  scroll?: [number, number];
};
const Context = createContext<{ data: WindowData; changed: () => void } | null>(null);
type ScopeProps = { memory: Memory; changed: () => void; children: ReactNode };

export function DeskScope({ memory, changed, children }: ScopeProps) {
  const [scope] = useState(() => ({ data: memory.desk ?? { view: {} }, changed }));
  useLayoutEffect(() => {
    memory.desk = scope.data;
  }, [memory, scope]);
  return <Context.Provider value={scope}>{children}</Context.Provider>;
}

export function WindowScope({ id, memory, changed, children }: ScopeProps & { id: string }) {
  const [scope] = useState(() => ({ data: memory.windows.get(id) ?? { view: {} }, changed }));
  useLayoutEffect(() => {
    memory.windows.set(id, scope.data);
  }, [memory, id, scope]);
  return <Context.Provider value={scope}>{children}</Context.Provider>;
}
export function useWindowMemory() {
  return useContext(Context);
}

// 只记录可序列化的视图偏好，不把每次输入和滚动传回整棵工作台。
export function useRemembered<T>(key: string, initial: T) {
  const memory = useWindowMemory();
  const [value, setValue] = useState<T>(() => {
    const view = memory?.data.view;
    return view && Object.hasOwn(view, key) ? (view[key] as T) : initial;
  });
  useLayoutEffect(() => {
    if (!memory || Object.is(memory.data.view[key], value)) return;
    if (!Object.hasOwn(memory.data.view, key) && Object.is(initial, value)) return;
    memory.data.view[key] = value;
    memory.changed();
  }, [value, key, memory]);
  return [value, setValue] as const;
}

export function useRememberedScroll(key: string) {
  const memory = useWindowMemory();
  const ref = useCallback(
    (node: HTMLElement | null) => {
      const top = memory?.data.view[key];
      if (!node || typeof top !== 'number' || top <= 0) return;
      // 资料列表异步到达；内容高度够用时再定位，用户先操作则停止等待。
      const observer = new ResizeObserver(restore);
      const entries = new MutationObserver(restore);
      function stop() {
        observer.disconnect();
        entries.disconnect();
      }
      function restore() {
        if (!node || !node.clientHeight) return;
        if (node.scrollHeight - node.clientHeight + 1 < Number(top)) return;
        node.scrollTop = Number(top);
        stop();
      }
      observer.observe(node);
      if (node.firstElementChild) observer.observe(node.firstElementChild);
      entries.observe(node, { childList: true, subtree: true });
      restore();
      node.addEventListener('wheel', stop, { passive: true });
      node.addEventListener('pointerdown', stop);
      return () => {
        stop();
        node.removeEventListener('wheel', stop);
        node.removeEventListener('pointerdown', stop);
      };
    },
    [memory, key]
  );
  return {
    ref,
    onScroll(event: React.UIEvent<HTMLElement>) {
      if (!memory || !event.currentTarget.clientHeight) return;
      const top = event.currentTarget.scrollTop;
      if (memory.data.view[key] === top) return;
      memory.data.view[key] = top;
      memory.changed();
    },
  };
}
