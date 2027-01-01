import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { describe } from '../api/index.ts';
import type { Branch } from './Desktop.tsx';
import { createScene, emptyScene, pendingScene, reveal, rootOf, type ChangeScene, type Scene } from './scenes.ts';
import { SceneStorage } from './sceneStorage.ts';

function activate(all: Scene[], scene: Scene) {
  const next = { ...scene, used: Math.max(Date.now(), all[0].used + 1) };
  return [next, ...all.filter((s) => s.key !== scene.key && !emptyScene(s))];
}

export function useScenes() {
  const [scenes, setScenes] = useState<Scene[]>([]);
  const [error, report] = useState('');
  const [loadError, setLoadError] = useState('');
  const [warning, setWarning] = useState('');
  const [storage] = useState(() => new SceneStorage(report));
  const [managing, manage] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const active = scenes[0];
  const previous = scenes[1];
  useEffect(() => {
    let live = true;
    storage.load().then(
      ({ scenes, warning }) => {
        if (!live) return;
        setWarning(warning);
        setScenes(scenes);
      },
      (e) => {
        if (!live) return;
        setLoadError(`无法读取工作现场，当前更改仅在本页保留：${describe(e)}`);
        setScenes([createScene(history.state?.talkRewind)]);
      }
    );
    return () => {
      live = false;
    };
  }, [storage]);
  useLayoutEffect(() => {
    if (active && !loadError) storage.track(scenes);
  }, [scenes, loadError]);
  useLayoutEffect(() => {
    if (!active) return;
    setRecent((keys) => [active.key, ...keys.filter((key) => key !== active.key)].slice(0, 3));
    if (!loadError) void storage.flush();
  }, [active?.key, loadError]);
  useEffect(() => {
    function visibility() {
      if (document.hidden) void storage.flush();
    }
    function warn(event: BeforeUnloadEvent) {
      if (loadError || storage.unsaved || scenes.some(pendingScene)) {
        void storage.flush();
        event.preventDefault();
        event.returnValue = true;
      }
    }
    window.addEventListener('beforeunload', warn);
    window.addEventListener('pagehide', storage.flush);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('pagehide', storage.flush);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [storage, scenes, loadError]);

  const change: ChangeScene = useCallback((key, update) => {
    setScenes((all) => all.map((s) => (s.key === key ? update(s) : s)));
  }, []);
  function switchTo(key: string) {
    setScenes((all) => {
      const target = all.find((s) => s.key === key);
      return target && target !== all[0] ? activate(all, target) : all;
    });
    manage(false);
  }
  function start(name?: string) {
    const scene = createScene(undefined, name);
    scene.memory.typing = true;
    scene.memory.focused = scene.home;
    setScenes((all) => activate(all, scene));
    manage(false);
  }
  function navigate(branches: Branch[], id?: string, promote = false) {
    if (!id) return start();
    const root = rootOf(id, branches);
    setScenes((all) => {
      const current = all[0];
      const owner = all.find((s) => s.root === root);
      const local = current.panes.some((p) => p.id === id);
      const target = local && (promote || id !== root) ? current : (owner ?? createScene(root));
      // 从别处点主对话，是回到现场，而非覆盖用户上次最大化的子窗口。
      const returning = id === root && target !== current && !promote && target.panes.some((p) => p.id === id);
      const next = returning ? target : reveal(target, id, promote);
      return activate(all, next);
    });
  }
  function remove(key: string) {
    const target = scenes.find((s) => s.key === key);
    if (!target || pendingScene(target)) return;
    if (!confirm('移除此现场的窗口布局、未发送的输入、附件和未保存的笔记？已发送的对话和已保存的资料不受影响。'))
      return;
    const blank = createScene();
    setScenes((all) => {
      const rest = all.filter((s) => s.key !== key);
      return rest.length ? rest : [blank];
    });
  }
  useEffect(() => {
    if (!active) return;
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        document.querySelector('dialog[open]')
      )
        return;
      if (event.code === 'Backquote' && previous) switchTo(previous.key);
      else if (event.code === 'KeyW') manage(true);
      else if (event.code === 'BracketLeft' || event.code === 'BracketRight') {
        // 使用创建顺序循环，而非每次激活都会改变的最近使用顺序。
        const order = scenes.slice().sort((a, b) => a.created - b.created);
        const offset = event.code === 'BracketLeft' ? -1 : 1;
        switchTo(order[(order.indexOf(active) + offset + order.length) % order.length].key);
      } else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [scenes]);
  return {
    scenes,
    active,
    previous,
    change,
    switchTo,
    start,
    navigate,
    remove,
    managing,
    manage,
    hot: scenes.filter((s) => s === active || recent.includes(s.key) || pendingScene(s)),
    changed: (key: string) => {
      if (!loadError) storage.changed(key);
    },
    error: loadError || (error && `工作现场未保存：${error}`) || warning,
    retry: error ? storage.retry : undefined,
  };
}
