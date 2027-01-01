import type { Kind } from '@shared/settings/channels.ts';

type Fields = Partial<Record<'url' | 'key' | 'name', string>>;

// 不把无法区分的名称和密钥发给模型或探测接口，交给用户在本地核对。
export function recognize(raw: string, kind: Kind): Fields {
  const multipleModels = kind === 'chat';
  const nameRequired = kind === 'image';
  const fields: Fields = {};
  const rest: string[] = [];
  function put(field: keyof Fields, value: string) {
    if (multipleModels && field === 'name' && fields.name) {
      fields.name += `\n${value}`;
      return;
    }
    if (fields[field]) throw new Error('发现重复信息，请每次只粘贴一组配置。');
    fields[field] = value;
  }
  for (const line of raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    const match = line.match(
      /^(?:api[ _-]?)?(base[ _-]?url|url|地址|key|密钥|model|模型(?:名称)?|名称|name)\s*[:：=]\s*(.+)$/i
    );
    const label = match?.[1].toLowerCase();
    const value = (match?.[2] ?? line).replace(/^['"]|['"]$/g, '').trim();
    if (label?.endsWith('url') || label === '地址' || /^https?:\/\//i.test(value)) put('url', value);
    else if (label === 'key' || label === '密钥' || /^bearer\s/i.test(value))
      put('key', value.replace(/^bearer\s+/i, ''));
    else if (label) put('name', value);
    else rest.push(value);
  }
  if (!fields.key) {
    const prefixed = rest.filter((s) => /^(sk[-_]|tvly-|AIza|xai-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(s));
    const keys = prefixed.length ? prefixed : rest.filter((s) => /^[a-zA-Z0-9_+=]{24,}$/.test(s));
    if (keys.length === 1) put('key', rest.splice(rest.indexOf(keys[0]), 1)[0]);
    else if (rest.length === 1 && (fields.name || !nameRequired)) put('key', rest.pop()!);
  }
  if (multipleModels && fields.key && rest.length && !fields.name) put('name', rest.splice(0).join('\n'));
  if (rest.length === 1 && fields.key) put('name', rest.pop()!);
  if (rest.length) throw new Error('名称和密钥不易区分，请在对应行前加上「名称：」或「Key：」。');
  return fields;
}
