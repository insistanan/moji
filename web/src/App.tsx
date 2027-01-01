import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence } from 'motion/react';
import { EmptyTile, layouts } from './workbench/SplitPicker.tsx';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import { api, describe, request } from './api/index.ts';
import { Navigation } from './navigation/Navigation.tsx';
import { useHistory } from './navigation/useHistory.ts';
import { SettingsPanel, type Panel } from './settings/SettingsPanel.tsx';
import { arrange, box, type Branch, type Index, type Move, type Pane, type Place } from './workbench/Desktop.tsx';
import { QuoteTargets, type Material } from './workbench/References.tsx';
import { LibraryButtons, useLibrary } from './workbench/Library.tsx';
import { SceneButtons, SceneSwitcher } from './workbench/SceneSwitcher.tsx';
import { useScenes } from './workbench/useScenes.ts';
import { field, reveal, seenIn, windowCount, type Scene } from './workbench/scenes.ts';
import { DeskScope, WindowScope } from './workbench/windowMemory.tsx';
import { ContentDesk } from './reading/ContentDesk.tsx';
import { useSplit } from './workbench/useSplit.ts';

import { ChatWindow, type Seed } from './ChatWindow.tsx';
import './workbench/split.css';
import './workbench/desktop.css';

const blankIndex: Index = { questions: [], current: 0, jump: () => {} };

function useBranchFeed(scene: Scene | undefined, setError: (error: string) => void) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [ready, setReady] = useState(false);
  const visible =
    scene?.panes
      .filter((p) => p.id && seenIn(scene, p.key))
      .map((p) => p.id)
      .join(',') ?? '';
  const [unread, mark] = useState(new Set<string>());
  const feed = useHistory();
  const previous = useRef(feed.items);
  const items = feed.items ?? [];
  const ids = items
    .map((i) => i.id)
    .sort()
    .join(',');
  const [treeVersion, refreshTree] = useState(0);
  useEffect(() => {
    let active = true;
    request<Branch[]>('branches').then(
      (b) => {
        if (active) {
          setBranches(b);
          setReady(true);
        }
      },
      (e) => {
        if (active) setError(describe(e));
      }
    );
    return () => {
      active = false;
    };
  }, [ids, treeVersion]);
  useEffect(() => {
    const was = previous.current;
    previous.current = feed.items;
    if (!was) return;
    mark((prev) => {
      const next = new Set(prev);
      const seen = new Set(visible.split(','));
      for (const item of feed.items ?? []) {
        if (seen.has(item.id)) next.delete(item.id);
        else if (item.status === 'idle' && was.some((i) => i.id === item.id && i.status === 'running'))
          next.add(item.id);
      }
      return next;
    });
  }, [feed.items, visible]);
  return { branches, feed, items, unread, refreshTree, ready };
}
function parkedPanes(panes: Pane[], branches: Branch[], quotes: Record<string, Material[]>) {
  return panes.filter(
    (p) =>
      p.place === 'rest' &&
      (p.origin || p.parked || quotes[p.key]?.length || p.dirty || (p.id && branches.some((b) => b.session === p.id)))
  );
}
function libraryChat(center: Pane, settings?: Settings) {
  const model = center.model;
  return model && settings?.chatChannels.some((c) => c.id === model.channelId && c.models.includes(model.model))
    ? model
    : settings?.chat;
}
export function App() {
  const [settings, setSettings] = useState<Settings>();
  const [menu, setMenu] = useState<Panel>();
  const [error, setError] = useState('');
  const manager = useScenes();
  const { active, change, scenes } = manager;
  const [index, setIndex] = useState(blankIndex);
  const tree = useBranchFeed(active, setError);
  const { branches, feed, items, unread, refreshTree, ready } = tree;
  function load() {
    setError('');
    api.settings().then(
      (s) => {
        setSettings(s);
        if (!s.chat) setMenu('chat');
      },
      (e) => setError(describe(e))
    );
  }
  useEffect(load, []);
  if (!active)
    return (
      <div role="status" className="status opening">
        正在恢复工作现场…
      </div>
    );
  const center = active.panes.find((p) => p.place === 'center')!;
  const counts = new Map<string, number>();
  const notices = new Set(unread);
  for (const scene of scenes) {
    if (!scene.root) continue;
    counts.set(scene.root, windowCount(scene));
    if (scene.panes.some((p) => p.id && unread.has(p.id))) notices.add(scene.root);
  }
  return (
    <div className="workspace">
      <Navigation
        feed={feed}
        parents={new Map(branches.map((b) => [b.session, b.parent]))}
        extras={
          <>
            <LibraryButtons setWindows={field(change, active.key, 'panels')} />
            <SceneButtons manager={manager} />
          </>
        }
        id={center.id}
        {...(active.split ? blankIndex : index)}
        expanded={active.split ? !!active.splitRail : active.rail !== false}
        setExpanded={(value) => change(active.key, (s) => ({ ...s, [s.split ? 'splitRail' : 'rail']: value }))}
        counts={counts}
        unread={notices}
        open={(id, promote) => manager.navigate(branches, id, promote)}
        settings={() => setMenu('menu')}
        disabled={!settings || !ready}
      />
      {manager.hot.map((scene) => {
        const changed = () => manager.changed(scene.key);
        return (
          <DeskScope key={scene.key} memory={scene.memory} changed={changed}>
            <ContentDesk
              active={active === scene}
              primary={scene.panes.find((p) => p.place === 'center')?.id}
              items={items}
              reveal={(id) => change(scene.key, (current) => reveal(current, id))}
            >
              <SceneCanvas
                scene={scene}
                active={active === scene}
                tree={tree}
                change={change}
                changed={changed}
                setIndex={setIndex}
                settings={settings}
                setSettings={setSettings}
              />
            </ContentDesk>
          </DeskScope>
        );
      })}
      {error && (
        <div className="scene-alert" role="alert">
          {error}
          <button
            onClick={() => {
              load();
              refreshTree((n) => n + 1);
            }}
          >
            重试
          </button>
        </div>
      )}
      {manager.error && (
        <div className="scene-alert" role="alert">
          {manager.error}
          {manager.retry && <button onClick={manager.retry}>重试</button>}
        </div>
      )}
      <AnimatePresence>
        {manager.managing && <SceneSwitcher key="scenes" manager={manager} items={items} />}
        {menu && settings && (
          <SettingsPanel
            readOnlyChannel={false}
            key={menu}
            initial={menu}
            settings={settings}
            update={setSettings}
            close={() => setMenu(undefined)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

function SceneCanvas({
  scene,
  active,
  tree,
  change,
  changed,
  setIndex,
  settings,
  setSettings,
}: {
  scene: Scene;
  active: boolean;
  tree: ReturnType<typeof useBranchFeed>;
  change: ReturnType<typeof useScenes>['change'];
  changed: () => void;
  setIndex: (index: Index) => void;
  settings?: Settings;
  setSettings: (settings: Settings) => void;
}) {
  const { panes, quotes, memory } = scene;
  const setPanes = field(change, scene.key, 'panes');
  const setQuotes = field(change, scene.key, 'quotes');
  const center = panes.find((p) => p.place === 'center')!;
  const { branches, feed, items, unread, refreshTree } = tree;
  const models = useRef(new Map<string, ChatChoice>());
  const modelFor = (id: string) => models.current.get(id) ?? settings?.chat;
  const split = useSplit({
    split: scene.split,
    setSplit: field(change, scene.key, 'split'),
    panes,
    setPanes,
    center,
    branches,
    items,
    modelFor,
    isArchived: feed.archive.isArchived,
    hasQuotes: (key) => !!quotes[key]?.length,
  });
  function move(key: string, patch: Parameters<Move>[1]) {
    if (split.count && patch.place === 'rest') {
      split.remove(key);
      setPanes((all) => all.map((p) => (p.key === key ? { ...p, place: 'rest', parked: true } : p)));
      return;
    }
    if (split.count && patch.tile !== undefined) return split.fill(patch.tile, { key });
    if (split.count && (!patch.place || patch.place === 'float')) return split.float(key, patch);
    const home = patch.place && patch.place !== 'center' && center.key === key ? box('center') : undefined;
    setPanes((all) => arrange(all, key, patch, home));
    if (patch.place) split.exit();
  }
  function add(place: Place, seed: Seed, id?: string, locate?: string) {
    if ((place === 'left' || place === 'right') && innerWidth > 900) {
      const slots = canvas.current?.querySelectorAll(':scope > [data-place=' + place + ']').length ?? 0;
      if ((canvas.current?.clientHeight ?? innerHeight) / (slots + 1) < 330) place = 'float';
    }
    const pane: Pane = {
      ...box('rest', panes.length),
      id,
      locate,
      model: id ? modelFor(id) : undefined,
      ...seed,
    };
    if (split.count && seed.origin) {
      split.include(pane);
      setPanes((all) => [...all, { ...pane, parked: true }]);
    } else {
      split.exit();
      setPanes((all) => arrange([...all, pane], pane.key, { place }));
    }
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLTextAreaElement>(`[data-window="${pane.key}"] .composer textarea`)
        ?.focus({ preventScroll: true })
    );
  }
  function open(id?: string, place?: Place, locate?: string) {
    if (id && !place && !locate) return change(scene.key, (s) => reveal(s, id));
    place ??= 'center';
    const target = panes.find((p) => (id ? p.id === id || (p.origin && id === `fork-${p.key}`) : !p.id && !p.origin));
    if (!target) return add(place, {}, id, locate);
    if (!id)
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLTextAreaElement>(`[data-window="${target.key}"] .composer textarea`)
          ?.focus({ preventScroll: true })
      );
    const home = target === center && place !== 'center' ? box('center') : undefined;
    setPanes((all) => arrange(all, target.key, { place, locate, order: Date.now() }, home));
    split.exit();
  }
  function quote(key: string, value: Material) {
    setQuotes((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), { ...value }] }));
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLTextAreaElement>(`[data-window="${key}"] .composer textarea`)
        ?.focus({ preventScroll: true })
    );
  }
  const library = useLibrary({
    active,
    windows: scene.panels,
    setWindows: field(change, scene.key, 'panels'),
    memory,
    changed,
    open,
    quote: (value) => quote(center.key, value),
    chat: libraryChat(center, settings),
  });
  const canvas = useRef<HTMLDivElement>(null);
  function rememberFocus(e: React.SyntheticEvent) {
    const target = e.target as HTMLElement;
    const key = target.closest<HTMLElement>('[data-pane]')?.dataset.pane;
    if (!active || !key) return;
    const typing = target.matches('.composer textarea');
    if (memory.focused === key && memory.typing === typing) return;
    memory.focused = key;
    memory.typing = typing;
    changed();
  }
  useLayoutEffect(() => {
    const area = canvas.current!;
    if (!active) return;
    if (scene.split && memory.scroll) area.scrollTo(...memory.scroll);
    const pane = Array.from(area.querySelectorAll<HTMLElement>('[data-pane]')).find(
      (p) => p.dataset.pane === memory.focused
    );
    if (!pane) return;
    const input = memory.typing && pane.querySelector<HTMLTextAreaElement>('.composer textarea');
    const control = input || pane.querySelector<HTMLElement>('.branch-title, .pane-grip');
    function focus() {
      if (area.hidden || !control?.isConnected) return;
      control.focus({ preventScroll: true });
      const caret = memory.focused && memory.windows.get(memory.focused)?.caret;
      if (input && caret) input.setSelectionRange(...caret);
    }
    const dialog = document.querySelector('dialog[open]');
    if (!dialog) focus();
    else {
      dialog.addEventListener('close', focus, { once: true });
      return () => dialog.removeEventListener('close', focus);
    }
  }, [active, memory]);
  useLayoutEffect(() => {
    for (const pane of panes) if (pane.id && pane.model) models.current.set(pane.id, pane.model);
    const area = canvas.current!;
    for (const side of ['left', 'right']) {
      const windows = area.querySelectorAll<HTMLElement>(`:scope > [data-place=${side}]`);
      let widest = 0;
      windows.forEach((node, i) => {
        widest = Math.max(widest, Number(node.dataset.width));
        node.style.setProperty('--slot', String(i));
        node.style.setProperty('--count', String(windows.length));
      });
      area.style.setProperty('--' + side + '-size', `${widest}px`);
    }
  });
  const parked = split.count ? [] : parkedPanes(panes, branches, quotes);
  const title = (p: Pane) => items.find((item) => item.id === p.id)?.title ?? p.quote?.slice(0, 22) ?? '待提问';
  const targets = split.views
    .filter((p) => p.place !== 'rest' || parked.includes(p))
    .map((p) => ({
      key: p.key,
      session: p.id,
      position:
        p.tile !== undefined
          ? '分屏'
          : { center: '中央', left: '左侧', right: '右侧', float: '浮窗', rest: '收起' }[p.place],
      label: title(p),
      insert(value: Material) {
        quote(p.key, value);
        if (p.tile !== undefined) return;
        if (p.place === 'rest' || p.place === 'float') move(p.key, { place: 'float', order: Date.now() });
        if (matchMedia('(max-width: 900px)').matches) {
          library.park();
          if (p.place === 'center')
            setPanes((all) =>
              all.map((w) => (w.place === 'center' || w.place === 'rest' ? w : { ...w, place: 'rest', parked: true }))
            );
        }
      },
    }));
  function otherTargets(current: Pane) {
    return targets.filter((target) => target.key !== current.key && (!current.id || target.session !== current.id));
  }
  return (
    <QuoteTargets.Provider value={otherTargets(center)}>
      <div
        ref={canvas}
        hidden={!active}
        inert={!active}
        data-active={active || undefined}
        onPointerDownCapture={rememberFocus}
        onFocusCapture={rememberFocus}
        onSelectCapture={(e) => {
          const target = e.target;
          if (!active || !(target instanceof HTMLTextAreaElement) || !target.matches('.composer textarea')) return;
          const key = target.closest<HTMLElement>('[data-pane]')?.dataset.pane;
          const data = key && memory.windows.get(key);
          if (!data || (data.caret?.[0] === target.selectionStart && data.caret[1] === target.selectionEnd)) return;
          data.caret = [target.selectionStart, target.selectionEnd];
          changed();
        }}
        onScroll={(e) => {
          if (!active || !scene.split) return;
          memory.scroll = [e.currentTarget.scrollLeft, e.currentTarget.scrollTop];
          changed();
        }}
        className="canvas"
        data-split={split.count || undefined}
        style={split.count ? layouts[split.count][split.currentLayout].canvasStyle : undefined}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-moji-branch')) e.preventDefault();
        }}
        onDrop={(e) => {
          const id = e.dataTransfer.getData('application/x-moji-branch');
          if (id && items.some((i) => i.id === id)) {
            e.preventDefault();
            change(scene.key, (s) => reveal(s, id));
          }
        }}
      >
        {split.slots.map(
          (slot, tile) => active && slot === null && <EmptyTile key={`empty-${tile}`} tile={tile} split={split} />
        )}
        {split.views.map((p) => (
          <QuoteTargets.Provider key={p.key} value={otherTargets(p)}>
            <WindowScope id={p.key} memory={memory} changed={changed}>
              <ChatWindow
                active={active}
                pane={p}
                panes={split.views}
                split={split}
                move={move}
                add={add}
                open={open}
                quotes={quotes[p.key] ?? []}
                setQuotes={setQuotes}
                transfer={(kind, value) => (kind === 'quote' ? quote(p.key, value) : library.transfer(kind, value))}
                setIndex={setIndex}
                settings={settings}
                update={setSettings}
                setPanes={setPanes}
                archive={feed.archive}
                created={() => refreshTree((n) => n + 1)}
                branches={branches}
                items={items}
                unread={unread}
              />
            </WindowScope>
          </QuoteTargets.Provider>
        ))}
        {library.panels}
        {parked.length === 1 && (
          <button
            type="button"
            className="parked"
            title={`恢复：${title(parked[0])}`}
            aria-label={`恢复已收起的对话：${title(parked[0])}`}
            onClick={() => move(parked[0].key, { place: 'float' })}
          >
            已收起 · 1
          </button>
        )}
        {parked.length > 1 && (
          <details className="parked">
            <summary>已收起 · {parked.length}</summary>
            {parked.map((p) => (
              <button
                key={p.key}
                onClick={(e) => {
                  e.currentTarget.closest('details')!.open = false;
                  move(p.key, { place: 'float' });
                }}
              >
                {title(p)}
              </button>
            ))}
          </details>
        )}
      </div>
    </QuoteTargets.Provider>
  );
}
