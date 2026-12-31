export function numeric(value: string) {
  const match =
    /^([¥￥$]?)([+−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|％|条|年|月|日|万亿元|亿元|万元|元|亿|万|点|人|次|个|股|台|倍|天|小时|分钟|秒|ms|[KMG]B|km|kg|°C|℃)?$/i.exec(
      value.trim()
    );
  if (!match) return undefined;
  const number = Number(match[2].replaceAll(',', '').replace('−', '-'));
  return Number.isFinite(number) ? { value: number, unit: match[1] + (match[3] ?? '').replace('％', '%') } : undefined;
}

export function axisValues(labels: string[]) {
  const values = labels.map(numeric);
  if (values.every(Boolean) && new Set(values.map((item) => item!.unit)).size === 1)
    return values.map((item) => item!.value);
  const dates = labels.map((label) => (/^\d{4}-\d{2}(?:-\d{2})?$/.test(label) ? Date.parse(label) : NaN));
  if (dates.every(Number.isFinite)) return dates;
}

const normalise = (value: string) =>
  value
    .normalize('NFKC')
    .replaceAll('−', '-')
    .replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1');
export function supportedData(
  item: Extract<import('./page.ts').ContentItem, { kind: 'table' | 'stat' }>,
  source: string
) {
  const text = normalise(source);
  const tokens = (value: string) => value.match(/-?\d+(?:\.\d+)?%?/g) ?? [];
  const known = new Set(tokens(text));
  if (item.unit && !text.includes(normalise(item.unit))) return false;
  if (item.kind === 'stat') {
    const label = normalise(item.value + (item.unit ?? '')).replace(/\s/g, '');
    const n = numeric(label);
    if (!tokens(label).length || !tokens(label).every((t) => known.has(t))) return false;
    return (!n?.unit && !item.unit) || text.replace(/\s/g, '').includes(label);
  }
  return item.rows.flat().every((cell) => {
    const value = normalise(cell);
    if (!tokens(value).every((t) => known.has(t))) return false;
    return !numeric(value)?.unit || text.replace(/\s/g, '').includes(value.replace(/\s/g, ''));
  });
}
