import { useState } from 'react';
import { CornerUpLeft, Layers, Pencil, Pin, PinOff, Plus, X } from 'lucide-react';
import type { Conversation } from '@shared/chat/messages.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { pendingScene, reveal, windowCount, type Scene } from './scenes.ts';
import type { useScenes } from './useScenes.ts';
import './scenes.css';

type Manager = ReturnType<typeof useScenes>;
export function SceneButtons({ manager }: { manager: Manager }) {
  const { previous, manage, switchTo } = manager;
  return (
    <>
      <button type="button" title="工作现场 · Alt + W" onClick={() => manage(true)}>
        <Layers />
        现场
      </button>
      {previous && (
        <button
          type="button"
          className="last-scene"
          title="返回上一个现场 · Alt + `"
          aria-label="返回上一个现场"
          onClick={() => switchTo(previous.key)}
        >
          <CornerUpLeft />
        </button>
      )}
    </>
  );
}

export function SceneSwitcher({ manager, items }: { manager: Manager; items: Conversation[] }) {
  const { scenes, active, manage, switchTo, start, change, remove } = manager;
  const [name, setName] = useState('');
  const [editing, edit] = useState<string>();
  const labels = new Map(items.map((item) => [item.id, item.title || '未命名对话']));
  const available = items.filter((item) => !active.panes.some((p) => p.id === item.id));
  function title(s: Scene) {
    const draft = s.memory.windows.get(s.home)?.draft;
    const root = s.root ?? s.panes.find((p) => p.place === 'center')?.id;
    return s.name || labels.get(root ?? '') || draft?.text.trim().slice(0, 42) || (root ? '未命名对话' : '新对话');
  }
  function rename(scene?: Scene) {
    edit(scene?.key);
    setName(scene ? title(scene).slice(0, 48) : '');
  }
  return (
    <Dialog name="工作现场" close={() => manage(false)}>
      <div className="scene-manager">
        <h2>工作现场</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            if (editing) {
              change(editing, (s) => ({ ...s, name: name.trim() }));
              rename();
            } else start(name.trim());
          }}
        >
          <input
            key={editing ?? 'new'}
            autoFocus={!!editing}
            value={name}
            maxLength={48}
            aria-label="现场名称"
            placeholder="专题名称"
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" disabled={!name.trim()}>
            {!editing && <Plus />}
            {editing ? '保存名称' : '新建专题'}
          </button>
          {editing && (
            <button type="button" onClick={() => rename()}>
              取消
            </button>
          )}
        </form>
        {available.length > 0 && (
          <select
            aria-label="添加对话到当前现场"
            value=""
            onChange={(e) => {
              const id = e.target.value;
              if (id) change(active.key, (s) => reveal(s, id));
            }}
          >
            <option value="">添加对话到当前现场…</option>
            {available.map((item) => (
              <option key={item.id} value={item.id}>
                {labels.get(item.id)}
              </option>
            ))}
          </select>
        )}
        <div className="scene-list">
          {scenes
            .slice()
            .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
            .map((s) => {
              const label = title(s);
              const pin = s.pinned ? '取消固定' : '固定';
              const names = s.panes.flatMap((p) => (p.id && labels.has(p.id) ? [labels.get(p.id)] : []));
              const status = items.some((item) => item.status !== 'idle' && s.panes.some((p) => p.id === item.id));
              return (
                <div className="scene-row" key={s.key}>
                  <button
                    type="button"
                    aria-current={s === active ? 'true' : undefined}
                    onClick={() => switchTo(s.key)}
                  >
                    <strong>{label}</strong>
                    <small>
                      {s === active ? '当前 · ' : ''}
                      {s.topic ? '专题 · ' : ''}
                      {windowCount(s)} 个窗口
                      {status && ' · 进行中'}
                      {names.length > 0 && ` · ${names.join(' / ')}`}
                    </small>
                  </button>
                  <button
                    type="button"
                    title={pin}
                    aria-label={`${pin}：${label}`}
                    aria-pressed={!!s.pinned}
                    onClick={() => change(s.key, (old) => ({ ...old, pinned: !old.pinned }))}
                  >
                    {s.pinned ? <PinOff /> : <Pin />}
                  </button>
                  <button type="button" title="重命名" aria-label={`重命名：${label}`} onClick={() => rename(s)}>
                    <Pencil />
                  </button>
                  <button
                    type="button"
                    title="移除现场"
                    aria-label={`移除现场：${label}`}
                    disabled={pendingScene(s)}
                    onClick={() => {
                      remove(s.key);
                      if (editing === s.key) rename();
                    }}
                  >
                    <X />
                  </button>
                </div>
              );
            })}
        </div>
        <small>窗口布局、草稿和待发送附件保存在此浏览器中。</small>
        <small>Alt + ` 返回上一个现场　 Alt + [ / ] 切换现场</small>
      </div>
    </Dialog>
  );
}
