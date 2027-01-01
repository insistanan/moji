import { useState } from 'react';
import { motion } from 'motion/react';
import { Check } from 'lucide-react';
import { providers, type Settings, type Provider } from '@shared/settings/channels.ts';
import type { SettingsEdit } from '@shared/settings/schema.ts';
import { describe } from '../api/index.ts';
import { ConnectionSubmit, EntryMode, parseAddress, PasteField } from './ConnectionFields.tsx';
import { recognize } from './recognize.ts';

const options = Object.entries(providers) as [Provider, (typeof providers)[Provider]][];
interface FormProps {
  kind: 'search' | 'image';
  settings: Settings;
  submit: (edit: Extract<SettingsEdit, { kind: 'search' | 'image' }>) => void;
  busy: boolean;
  readOnlyChannel: boolean;
}
export function Connection({ kind, settings, submit, busy, readOnlyChannel }: FormProps) {
  const search = kind === 'search';
  const existing = search ? undefined : settings.image;
  const [provider, setProvider] = useState<Provider>('tavily');
  const [url, setUrl] = useState<string>(search ? providers.tavily.url : (existing?.url ?? ''));
  const [key, setKey] = useState('');
  const [name, setName] = useState(existing?.model ?? '');
  const [quick, setQuick] = useState(!search && !existing);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [detected, setDetected] = useState(false);
  const [custom, setCustom] = useState(false);
  const defaultUrl = search && providers[provider].url && !custom;
  function parse(raw: string) {
    try {
      const fields = recognize(raw, kind);
      if (!fields.url && !search) throw new Error('请添加 API 地址，或选择分别填写。');
      if (fields.url) {
        const address = parseAddress(fields.url);
        const base = address.href.replace(/\/+$/, '');
        if (search) {
          const preset = options.find(([, p]) => p.url === address.origin);
          if (readOnlyChannel && preset && !preset[1].read) throw new Error('请选择支持正文读取的服务商。');
          if (preset) setProvider(preset[0]);
          setCustom(base !== preset?.[1].url);
        }
        setUrl(base);
      }
      setKey(fields.key ?? '');
      setName(fields.name ?? '');
      setText('');
      setError('');
      setQuick(false);
      setDetected(true);
    } catch (e) {
      setError(describe(e));
    }
  }
  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (quick) return parse(text);
    const info = { url: url.trim(), key: key.trim() };
    if (info.key && name.trim() === info.key) return setError('名称不能与密钥相同。');
    if (search) submit({ kind: 'search', value: { ...info, name: name.trim() || providers[provider].name, provider } });
    else submit({ kind: 'image', value: { ...info, model: name.trim() } });
  }
  return (
    <form onSubmit={save}>
      {search && (
        <label>
          服务商
          <select
            value={provider}
            onChange={(e) => {
              const p = e.target.value as Provider;
              setProvider(p);
              setUrl(providers[p].url);
              setCustom(false);
              setKey('');
              setName('');
              setText('');
              setDetected(false);
              setError('');
            }}
          >
            {options
              .filter(([, p]) => !readOnlyChannel || p.read)
              .map(([id, p]) => (
                <option key={id} value={id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
      )}
      <EntryMode
        busy={busy}
        quick={quick}
        onChange={(next) => {
          setQuick(next);
          setError('');
          setDetected(false);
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
          placeholder={`API 地址\nAPI Key${search && provider === 'searxng' ? '（可选）' : ''}\n${search ? '渠道名称（可选）' : '模型名称'}`}
        />
      ) : (
        <motion.div initial={{ opacity: 0.3, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }}>
          {detected && (
            <div className="detected" role="status">
              <Check />
              已识别，请核对连接信息
            </div>
          )}
          {defaultUrl ? (
            <button type="button" className="endpoint" onClick={() => setCustom(true)}>
              {url} · 修改
            </button>
          ) : (
            <label>
              API 地址
              <input
                type="url"
                required
                placeholder="https://…/v1"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setKey('');
                }}
              />
            </label>
          )}
          <label>
            API Key{search && provider === 'searxng' && '（可选）'}
            <input
              type="password"
              autoComplete="new-password"
              placeholder={existing ? '重新输入密钥' : '输入密钥'}
              required={!search || provider !== 'searxng'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <label>
            {search ? '渠道名称（可选）' : '模型名称'}
            <input
              required={!search}
              placeholder={search ? providers[provider].name : '模型 ID'}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        </motion.div>
      )}
      {error && <p role="alert">{error}</p>}
      <ConnectionSubmit busy={busy} quick={quick} text={text} label="保存配置" />
    </form>
  );
}
