import { createStore, promisifyRequest, values } from 'idb-keyval';
import { describe } from '../api/index.ts';
import { finishWritingMigration, recoverWriting } from './Library.tsx';
import { layouts } from './SplitPicker.tsx';
import { createScene, type Scene } from './scenes.ts';
import type { WindowData } from './windowMemory.tsx';

const store = createStore('moji-scenes', 'desktops');
type RecordV1 = { version: 1; revision: number; scene: Scene };

function snapshot(scene: Scene): Scene {
  const windows = new Map<string, WindowData>();
  for (const pane of [...scene.panes, ...scene.panels]) {
    const data: WindowData = scene.memory.windows.get(pane.key) ?? { view: {} };
    const { draft, reading, view } = data;
    const safe: WindowData = { reading, view: { ...view } };
    if (draft) {
      safe.caret = data.caret;
      safe.draft = {
        text: draft.text,
        images: draft.images,
        documents: draft.documents.map((doc) => {
          if (!('snapshot' in doc)) return doc;
          // 只保存原件和上传计划；口令、上传凭证、任务与回调不跨重启。
          return (
            doc.saved ?? { snapshot: doc.snapshot, plan: doc.plan, data: doc.data, listeners: new Set<() => void>() }
          );
        }),
      };
    }
    if ('question' in pane && pane.question && !safe.draft)
      safe.draft = { text: pane.question, documents: [], images: [] };
    windows.set(pane.key, safe);
  }
  const desk = scene.memory.desk;
  return {
    ...scene,
    memory: { ...scene.memory, windows, desk: desk && { view: { ...desk.view } } },
    panes: scene.panes.map(({ question, pending, locate, ...pane }) => pane),
    panels: scene.panels.map(({ locked, previewing, ...panel }) => panel),
    quotes: Object.fromEntries(Object.entries(scene.quotes).filter(([key, list]) => list.length && windows.has(key))),
  };
}

function restore(record: RecordV1) {
  const { scene, version } = record;
  if (
    version !== 1 ||
    !scene?.key ||
    !Number.isSafeInteger(record.revision) ||
    !(scene.memory?.windows instanceof Map) ||
    !Array.isArray(scene.panels) ||
    !Array.isArray(scene.panes) ||
    scene.panes.filter((p) => p.place === 'center').length !== 1
  )
    throw new Error('工作现场记录格式异常，原记录已保留。');
  const { split } = scene;
  const keys = new Set(scene.panes.map((p) => p.key));
  if (
    split &&
    (!Array.isArray(split.slots) ||
      !layouts[split.slots.length]?.[split.layout] ||
      !(split.overlays instanceof Map) ||
      !(split.temporary instanceof Set) ||
      split.slots.some((key) => key !== null && !keys.has(key)) ||
      [...split.overlays.keys()].some((key) => !keys.has(key)))
  )
    throw new Error('无法恢复分屏布局，原记录已保留。');
  // 缓存不是指令队列。即使在首发请求中途退出，也不自动重放 /side。
  const restored = snapshot(scene);
  // 旧现场没有独立内容桌，沿用上次主窗口的视图。各对话的固定 ID 要等正文载入后才能转成快照。
  if (!restored.memory.desk) {
    const center = restored.panes.find((pane) => pane.place === 'center')!;
    const previous = restored.memory.windows.get(center.key)!.view;
    const view: WindowData['view'] = {};
    for (const key of ['mode', 'wide', 'returnToBoard', 'columns', 'grid', 'kind', 'query', 'libraryTop', 'boardTop']) {
      if (Object.hasOwn(previous, key)) view[key] = previous[key];
    }
    const layout = previous.floatingLayout as { value: unknown } | undefined;
    if (layout) view.floatingLayout = layout.value;
    restored.memory.desk = { view };
  }
  const stack = [...restored.panes, ...restored.panels, ...(restored.split?.overlays.values() ?? [])];
  stack.sort((a, b) => a.order - b.order);
  const base = Date.now() - stack.length;
  stack.forEach((pane, i) => {
    pane.order = base + i;
  });
  return restored;
}

// 每次只写变化的现场。版本判断和写入必须在同一笔事务里，避免另一标签页覆盖草稿。
async function commit(key: string, revision: number, scene?: Scene) {
  await store('readwrite', async (table) => {
    const old = await promisifyRequest<RecordV1 | undefined>(table.get(key));
    if ((old?.revision ?? 0) !== revision) throw new Error('另一标签页已更改该现场，请先另存未发送的内容。');
    if (scene) table.put({ version: 1, revision: revision + 1, scene } satisfies RecordV1, key);
    else table.delete(key);
    await promisifyRequest(table.transaction);
  });
}

export class SceneStorage {
  private revisions = new Map<string, number>();
  private latest = new Map<string, Scene>();
  private dirty = new Set<string>();
  private failed = new Map<string, string>();
  private timer?: number;
  private saving = false;
  private migration?: { key: string; raw: string };
  constructor(private report: (error: string) => void) {}

  async load() {
    const records = await values<RecordV1>(store);
    const warnings = new Set<string>();
    const scenes: Scene[] = [];
    for (const record of records) {
      try {
        const scene = restore(record);
        this.revisions.set(scene.key, record.revision);
        this.latest.set(scene.key, scene);
        scenes.push(scene);
      } catch (e) {
        warnings.add(describe(e));
      }
    }
    scenes.sort((a, b) => b.used - a.used);
    if (!scenes.length) scenes.push(createScene(history.state?.talkRewind));
    const legacy = recoverWriting();
    if (legacy.error) warnings.add(legacy.error);
    if (legacy.raw) {
      const first = scenes[0];
      scenes[0] = { ...first, panels: [...first.panels, ...legacy.windows] };
      this.migration = { key: first.key, raw: legacy.raw };
    }
    return { scenes, warning: [...warnings].join('；') };
  }

  track(scenes: Scene[]) {
    const next = new Map(scenes.map((s) => [s.key, s]));
    for (const scene of scenes) {
      if (scene === this.latest.get(scene.key)) continue;
      const live = new Set([...scene.panes, ...scene.panels].map((p) => p.key));
      for (const key of scene.memory.windows.keys()) if (!live.has(key)) scene.memory.windows.delete(key);
      this.changed(scene.key);
    }
    for (const key of this.latest.keys()) if (!next.has(key)) this.changed(key);
    this.latest = next;
  }
  changed(key: string) {
    this.dirty.add(key);
    this.timer ??= window.setTimeout(this.flush, 220);
  }
  retry = () => {
    for (const key of this.failed.keys()) this.dirty.add(key);
    void this.flush();
  };
  flush = async () => {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.saving) return;
    this.saving = true;
    try {
      while (this.dirty.size) {
        const keys = [...this.dirty];
        this.dirty.clear();
        await Promise.all(
          keys.map(async (key) => {
            const current = this.latest.get(key);
            const rev = this.revisions.get(key) ?? 0;
            try {
              if (current || rev) await commit(key, rev, current && snapshot(current));
              if (current) this.revisions.set(key, rev + 1);
              else this.revisions.delete(key);
              if (current && this.migration?.key === key) {
                finishWritingMigration(this.migration.raw);
                this.migration = undefined;
              }
              this.failed.delete(key);
            } catch (e) {
              this.failed.set(key, describe(e));
            }
          })
        );
        this.report([...new Set(this.failed.values())].join('；'));
      }
    } finally {
      this.saving = false;
    }
  };
  get unsaved() {
    return this.failed.size > 0 || this.saving || this.dirty.size > 0;
  }
}
