import type { Dispatch, SetStateAction } from 'react';
import { arrange, box, type Branch, type Pane } from './Desktop.tsx';
import type { Material } from './References.tsx';
import type { Panel } from './paper.ts';
import { includeInSplit, type Split } from './useSplit.ts';
import type { Memory } from './windowMemory.tsx';

export type Scene = {
  key: string;
  home: string;
  root?: string;
  name?: string;
  topic?: boolean;
  pinned?: boolean;
  rail?: boolean;
  splitRail?: boolean;
  created: number;
  used: number;
  panes: Pane[];
  split?: Split;
  quotes: Record<string, Material[]>;
  panels: Panel[];
  memory: Memory;
};
export type ChangeScene = (key: string, update: (scene: Scene) => Scene) => void;
export function field<K extends 'panes' | 'quotes' | 'split' | 'panels'>(
  change: ChangeScene,
  key: string,
  name: K
): Dispatch<SetStateAction<Scene[K]>> {
  return (update) =>
    change(key, (scene) => {
      const value = typeof update === 'function' ? update(scene[name]) : update;
      if (scene[name] === value) return scene;
      const next: Scene = { ...scene, [name]: value };
      if (name === 'split' && !value) next.splitRail = false;
      if (!next.root) next.root = next.panes.find((p) => p.key === next.home)?.id;
      return next;
    });
}
export function createScene(root?: string, name?: string): Scene {
  const pane = { ...box('center'), id: root };
  return {
    key: crypto.randomUUID(),
    home: pane.key,
    root,
    name,
    topic: !!name,
    created: Date.now(),
    used: Date.now(),
    panes: [pane],
    panels: [],
    quotes: {},
    memory: { windows: new Map() },
  };
}
export function rootOf(id: string, branches: Branch[]) {
  const parents = new Map(branches.map((branch) => [branch.session, branch.parent]));
  while (parents.has(id)) id = parents.get(id)!;
  return id;
}
export function emptyScene(scene: Scene) {
  const [p] = scene.panes;
  return (
    !scene.root &&
    !scene.name &&
    !scene.pinned &&
    !scene.panels.length &&
    !scene.split &&
    scene.panes.length === 1 &&
    !p.id &&
    !p.origin &&
    !p.dirty &&
    !p.pending &&
    !scene.quotes[p.key]?.length &&
    !scene.memory.windows.get(p.key)?.draft
  );
}
export function pendingScene(scene: Scene) {
  return scene.panes.some((p) => p.pending || p.question) || scene.panels.some((p) => p.locked);
}
export function windowCount(scene: Scene) {
  const count = scene.split
    ? scene.split.slots.filter(Boolean).length + scene.split.overlays.size
    : scene.panes.filter((p) => p.place !== 'rest').length;
  return count + scene.panels.filter((panel) => panel.place !== 'rest').length;
}
export function seenIn(scene: Scene, key: string) {
  const { split } = scene;
  if (split) return split.slots.includes(key) || split.overlays.has(key);
  return scene.panes.some((p) => p.key === key && p.place !== 'rest');
}

// 普通切换只聚焦，只有明确要求“设为主对话”时才交换布局。
export function reveal(scene: Scene, id: string, promote = false): Scene {
  const found = scene.panes.find((p) => p.id === id || (p.origin && `fork-${p.key}` === id));
  const target: Pane = found ?? { ...box('rest', scene.panes.length), id };
  const key = target.key;
  let panes = found ? scene.panes : [...scene.panes, target];
  let split = scene.split;
  const order = Date.now();
  if (promote) {
    panes = arrange(panes, key, { place: 'center', order });
    split = undefined;
  } else if (split) {
    if (!seenIn(scene, key)) {
      split = includeInSplit(split, { ...target, order });
      const center = panes.find((p) => p.place === 'center')!;
      panes =
        !center.id && !center.origin
          ? arrange(panes, key, { place: 'center', order })
          : panes.map((p) => (p.key === key ? { ...p, parked: true } : p));
    } else if (split.overlays.has(key)) {
      const overlays = new Map(split.overlays);
      overlays.set(key, { ...overlays.get(key)!, order });
      split = { ...split, overlays };
    }
  } else if (matchMedia('(max-width: 900px)').matches) {
    panes = arrange(panes, key, { place: 'center', order }).map((p) =>
      p.key === key || p.place === 'rest' ? p : { ...p, place: 'rest', parked: true }
    );
  } else {
    const center = panes.find((p) => p.place === 'center')!;
    const blank = !center.id && !center.origin && !center.dirty && !scene.quotes[center.key]?.length;
    const place = target.place === 'rest' ? (blank ? 'center' : 'float') : target.place;
    panes = arrange(panes, key, { place, order });
  }
  return { ...scene, split, panes, memory: { ...scene.memory, focused: key, typing: false } };
}
