import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeft, Check, ChevronRight, Globe2, MessageCircle, Plus, Trash2 } from 'lucide-react';
import { FontPicker } from './Fonts.tsx';
import { SettingsMenu, type Panel } from './SettingsMenu.tsx';
import { providers, protocols, type Settings, type ChatChannel } from '@shared/settings/channels.ts';
import type { SettingsEdit } from '@shared/settings/schema.ts';
import { ChatConnection } from './ChatConnection.tsx';
import { api, describe } from '../api/index.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { Mark } from '../ui/Mark.tsx';
import { Connection } from './Connection.tsx';

export type { Panel } from './SettingsMenu.tsx';
interface Props {
  initial: Panel;
  settings: Settings;
  update: (s: Settings) => void;
  close: () => void;
  readOnlyChannel: boolean;
}
export function SettingsPanel({ initial, settings, update, close, readOnlyChannel }: Props) {
  const [panel, setPanel] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [remove, setRemove] = useState('');
  const [editing, setEditing] = useState<ChatChannel>();
  const welcome = panel === 'chat' && !settings.chat && initial === 'chat';
  const list = settings.channels;
  function go(to: Panel) {
    setError('');
    setRemove('');
    setPanel(to);
  }
  async function save(body: SettingsEdit, done: () => void = () => setRemove('')) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      update(await api.saveSettings(body));
      done();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }
  function confirm(id: string, body: SettingsEdit, done?: () => void) {
    if (remove !== id) {
      setRemove(id);
      return;
    }
    void save(body, done);
  }
  const back = () => go(panel === 'chat' ? 'chatChannels' : panel === 'search' && list.length ? 'channels' : 'menu');
  function saved() {
    if (initial === 'menu') go(panel === 'chat' ? 'chatChannels' : panel === 'search' ? 'channels' : 'menu');
    else close();
  }
  function removeButton(channel: { id: string; name: string }, kind: 'remove' | 'removeChat') {
    return (
      <button
        className="danger"
        disabled={busy}
        aria-label={`移除 ${channel.name}`}
        onClick={() => confirm(channel.id, { kind, id: channel.id })}
      >
        {remove === channel.id ? '确认移除' : <Trash2 />}
      </button>
    );
  }
  const approval = settings.autoApprove;
  function content() {
    switch (panel) {
      case 'menu':
        return <SettingsMenu settings={settings} go={go} />;
      case 'font':
        return <FontPicker />;
      case 'approval':
        return (
          <>
            <h2>默认自动通过</h2>
            {(['search', 'image'] as const).map((tool) => (
              <button
                key={tool}
                className="approval-option"
                role="switch"
                disabled={busy}
                aria-checked={approval[tool]}
                onClick={() => save({ kind: 'approval', tool, enabled: !approval[tool] })}
              >
                <span>
                  {tool === 'search' ? '联网搜索与网页读取' : '生成与编辑图片'}
                  <small>
                    {tool === 'search'
                      ? '允许向已配置的渠道发送搜索词和网址。'
                      : '不再逐张确认，每次调用都可能产生费用。'}
                  </small>
                </span>
                <i />
              </button>
            ))}
            <small className="font-info">
              这是对话的默认设置。输入框里的开关只影响当前对话，关闭后再次使用会先询问。
            </small>
          </>
        );
      case 'chatChannels':
        return (
          <>
            <h2>对话渠道</h2>
            {settings.chatChannels.map((c) => (
              <div className="row" key={c.id}>
                <button
                  className="chat-channel"
                  disabled={busy}
                  onClick={() => {
                    setEditing(c);
                    go('chat');
                  }}
                >
                  {settings.chat?.channelId === c.id ? <Check /> : <MessageCircle />}
                  <span>
                    {c.name}
                    <small>
                      {protocols[c.protocol]} · {c.models.length} 个模型
                    </small>
                  </span>
                  <ChevronRight />
                </button>
                {removeButton(c, 'removeChat')}
              </div>
            ))}
            <button
              className="primary"
              disabled={busy}
              onClick={() => {
                setEditing(undefined);
                go('chat');
              }}
            >
              <Plus />
              添加渠道
            </button>
          </>
        );
      case 'chat':
        return (
          <>
            <h2>{editing ? '编辑对话渠道' : welcome ? '连接对话模型' : '添加对话渠道'}</h2>
            <ChatConnection channel={editing} busy={busy} submit={(value) => save({ kind: 'chat', value }, saved)} />
          </>
        );
      case 'channels':
        return (
          <>
            <h2>搜索渠道</h2>
            {(['searchId', 'readId'] as const).map((op) => (
              <label key={op}>
                {op === 'searchId' ? '默认搜索' : '默认网页读取'}
                <select
                  disabled={busy}
                  value={settings[op] ?? ''}
                  onChange={(e) => save({ kind: 'select', op, id: e.target.value })}
                >
                  <option disabled value="">
                    暂无可用渠道
                  </option>
                  {list
                    .filter((c) => op === 'searchId' || providers[c.provider].read)
                    .map((c) => (
                      <option value={c.id} key={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
            ))}
            {list.map((c) => (
              <div className="row" key={c.id}>
                <Globe2 />
                {c.name}
                <small>{providers[c.provider].name}</small>
                {removeButton(c, 'remove')}
              </div>
            ))}
            <button className="primary" disabled={busy} onClick={() => go('search')}>
              <Plus />
              添加渠道
            </button>
          </>
        );
      case 'search':
      case 'image':
        return (
          <>
            <h2>
              {panel === 'search'
                ? readOnlyChannel
                  ? '连接网页读取'
                  : '添加搜索渠道'
                : settings.image
                  ? '更换图片服务'
                  : '连接图片服务'}
            </h2>
            <Connection
              kind={panel}
              settings={settings}
              busy={busy}
              readOnlyChannel={readOnlyChannel}
              submit={(edit) => save(edit, saved)}
            />
            {panel === 'image' && settings.image && (
              <button
                className="danger disconnect"
                disabled={busy}
                onClick={() => confirm(panel, { kind: 'image', value: null }, () => go('menu'))}
              >
                {remove === panel ? '确认断开连接' : '断开连接'}
              </button>
            )}
          </>
        );
    }
  }
  return (
    <Dialog
      name={welcome ? '连接对话模型' : '设置'}
      variant={welcome ? 'welcome' : undefined}
      close={() => !busy && close()}
    >
      <div className="eyebrow">
        {panel !== 'menu' && initial === 'menu' && (
          <button className="icon" disabled={busy} onClick={back} aria-label="返回">
            <ArrowLeft />
          </button>
        )}
        <Mark /> 墨叽
      </div>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={panel}
          initial={{ opacity: 0, x: 8 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -6 }}
          transition={{ duration: 0.15 }}
        >
          {content()}
          {error && <p role="alert">{error}</p>}
        </motion.div>
      </AnimatePresence>
    </Dialog>
  );
}
