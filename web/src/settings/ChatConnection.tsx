import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Plus, RefreshCw, X } from 'lucide-react';
import { protocols, type ChatChannel, type Protocol } from '../../../shared/contracts.ts';
import { api, describe } from '../api.ts';
import { recognize } from './recognize.ts';
import type { ChatInput } from '../../../shared/requests.ts';
import { ConnectionSubmit, EntryMode, parseAddress, PasteField } from './ConnectionFields.tsx';

interface Props {
  channel?: ChatChannel;
  busy: boolean;
  submit: (value: ChatInput) => void;
}

function modelLines(text: string) {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];
}

export function ChatConnection({ channel, busy, submit }: Props) {
  const [name, setName] = useState(channel?.name ?? '');
  const [url, setUrl] = useState(channel?.url ?? '');
  const [key, setKey] = useState('');
  const [protocol, setProtocol] = useState<Protocol>(channel?.protocol ?? 'chat');
  const [ids, setIds] = useState(channel?.models ?? ['']);
  const [quick, setQuick] = useState(!channel);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [catalog, setCatalog] = useState<string[]>();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const rows = useRef<HTMLDivElement>(null);
  const focusRow = useRef<number | undefined>(undefined);
  const models = ids.map((id) => id.trim()).filter(Boolean);
  const selected = new Set(models);
  const keepKey = !!channel && channel.url === url.trim().replace(/\/+$/, '');
  const credentials = { id: channel?.id, url: url.trim(), key: key.trim() || undefined, protocol };
  useEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (focusRow.current === undefined) return;
    rows.current?.querySelectorAll('input')[focusRow.current]?.focus();
    focusRow.current = undefined;
  }, [ids]);
  function updateIds(next: string[], focus?: number) {
    focusRow.current = focus;
    setIds(next.length ? next : ['']);
    setError('');
  }
  function addRow() {
    const empty = ids.findIndex((id) => !id.trim());
    if (empty >= 0) rows.current?.querySelectorAll('input')[empty]?.focus();
    else updateIds([...ids, ''], ids.length);
  }
  function reset() {
    request.current?.abort();
    setLoading(false);
    setCatalog(undefined);
    setQuery('');
    setError('');
  }
  function parse(raw: string) {
    try {
      const fields = recognize(raw, 'chat');
      if (!fields.url) throw new Error('请填写 API 地址。');
      const address = parseAddress(fields.url);
      reset();
      setUrl(address.href.replace(/\/+$/, ''));
      setKey(fields.key ?? '');
      setProtocol(
        address.hostname === 'api.anthropic.com'
          ? 'messages'
          : address.hostname === 'generativelanguage.googleapis.com'
            ? 'gemini'
            : 'chat'
      );
      updateIds(modelLines(fields.name ?? ''));
      setText('');
      setQuick(false);
    } catch (e) {
      setError(describe(e));
    }
  }
  async function load() {
    reset();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const list = await api.models(credentials, controller.signal);
      if (!controller.signal.aborted) setCatalog(list);
    } catch (e) {
      if (!controller.signal.aborted) setError(describe(e));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  const results = catalog?.filter((item) => item.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <form
      className={quick ? 'channel-paste' : 'channel-editor'}
      onSubmit={(e) => {
        e.preventDefault();
        if (quick) return parse(text);
        if (!models.length) return setError('请先读取并选择模型，或手动填写模型 ID。');
        if (selected.size !== models.length) return setError('模型 ID 重复，请修改或移除重复项。');
        let address: URL;
        try {
          address = parseAddress(url.trim());
        } catch (error) {
          return setError(describe(error));
        }
        setError('');
        submit({ ...credentials, name: name.trim() || address.host, models });
      }}
    >
      <EntryMode
        busy={busy}
        quick={quick}
        onChange={(next) => {
          reset();
          setQuick(next);
        }}
      />
      {quick ? (
        <PasteField
          value={text}
          parse={parse}
          onChange={(value) => {
            setText(value);
            setError('');
          }}
          placeholder={'API 地址\nAPI Key\n模型 ID（可选，每行一个）'}
        />
      ) : (
        <div className="channel-grid">
          <div className="connection-fields">
            <label>
              渠道名称
              <input value={name} placeholder="留空使用域名" onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              API 地址
              <input
                type="url"
                required
                value={url}
                placeholder="https://…/v1"
                onChange={(e) => {
                  reset();
                  setUrl(e.target.value);
                  setKey('');
                }}
              />
            </label>
            <label>
              API Key
              <input
                type="password"
                required={!keepKey}
                autoComplete="new-password"
                value={key}
                placeholder={keepKey ? '留空保留现有密钥' : '输入密钥'}
                onChange={(e) => {
                  reset();
                  setKey(e.target.value);
                }}
              />
            </label>
            <label>
              接口协议
              <select
                value={protocol}
                onChange={(e) => {
                  reset();
                  setProtocol(e.target.value as Protocol);
                }}
              >
                {Object.entries(protocols).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="channel-models">
            <div className="model-head">
              <span>
                模型 ID <b>{selected.size}</b>
              </span>
              <button
                type="button"
                disabled={busy || loading || !url.trim() || (!key.trim() && !keepKey)}
                onClick={load}
              >
                <RefreshCw className={loading ? 'fetching' : ''} />
                {loading ? '正在读取…' : catalog ? '刷新列表' : '读取模型'}
              </button>
            </div>
            <div className="model-rows" ref={rows}>
              {ids.map((id, index) => (
                <div key={index} className="model-row">
                  <input
                    value={id}
                    aria-label={`模型 ID ${index + 1}`}
                    placeholder="输入或粘贴模型 ID"
                    spellCheck={false}
                    autoCapitalize="none"
                    onChange={(e) => updateIds(ids.map((value, i) => (i === index ? e.target.value : value)))}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                      e.preventDefault();
                      addRow();
                    }}
                    onPaste={(e) => {
                      const raw = e.clipboardData.getData('text');
                      if (!raw.includes('\n')) return;
                      e.preventDefault();
                      const pasted = modelLines(raw);
                      if (pasted.length)
                        updateIds([...new Set([...ids.slice(0, index), ...pasted, ...ids.slice(index + 1)])]);
                    }}
                  />
                  <button
                    type="button"
                    disabled={busy || (!id && ids.length === 1)}
                    aria-label={`移除模型 ${id || index + 1}`}
                    onClick={() =>
                      updateIds(
                        ids.filter((_, i) => i !== index),
                        Math.max(0, Math.min(index, ids.length - 2))
                      )
                    }
                  >
                    <X />
                  </button>
                </div>
              ))}
            </div>
            <button type="button" className="add-model" disabled={busy} onClick={addRow}>
              <Plus />
              添加模型 ID
            </button>
            {results && (
              <div className="model-catalog">
                {catalog && catalog.length > 8 && (
                  <input
                    type="search"
                    aria-label="筛选模型"
                    placeholder="搜索模型"
                    value={query}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault();
                    }}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                )}
                <div>
                  {results.map((id) => (
                    <button
                      type="button"
                      aria-pressed={selected.has(id)}
                      key={id}
                      onClick={() => {
                        updateIds(selected.has(id) ? models.filter((item) => item !== id) : [...models, id]);
                        if (!selected.has(id))
                          requestAnimationFrame(() => {
                            if (rows.current) rows.current.scrollTop = rows.current.scrollHeight;
                          });
                      }}
                    >
                      <i>{selected.has(id) && <Check />}</i>
                      <span>{id}</span>
                    </button>
                  ))}
                  {!results.length && <small>没有匹配的模型</small>}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="channel-actions">
        <ConnectionSubmit busy={busy} quick={quick} text={text} label="保存渠道" />
      </div>
    </form>
  );
}
