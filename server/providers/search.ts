import { z } from 'zod';
import type { SearchChannel } from '../config.ts';
import type { WebImage } from '@shared/media/images.ts';
import { isWebUrl, request } from './http.ts';

const domain = z.string().regex(/^[a-z0-9.-]+$/i);
export const searchInput = z.object({
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(20).optional(),
  domains: z.array(domain).max(12).optional(),
  excludeDomains: z.array(domain).max(12).optional(),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
  images: z.boolean().optional(),
});
export const readInput = z.object({ url: z.string().max(8192).refine(isWebUrl, '需要有效的网页地址') });
const hit = z.object({
  title: z.string().trim().min(1),
  url: z.string().refine(isWebUrl),
  content: z.string().nullish(),
  summary: z.string().nullish(),
  snippet: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  description: z.string().nullish(),
  published_date: z.string().nullish(),
  publishedDate: z.string().nullish(),
  page_age: z.string().nullish(),
  date: z.string().nullish(),
});
const list = z.object({ results: z.array(hit) });
const picture = z.object({
  url: z.string().nullish(),
  description: z.string().nullish(),
  title: z.string().nullish(),
  img_src: z.string().nullish(),
  image: z.string().nullish(),
  thumbnail_src: z.string().nullish(),
  content: z.string().nullish(),
  snippet: z.string().nullish(),
  thumbnail: z.union([z.string(), z.object({ src: z.string().optional() })]).nullish(),
  properties: z.object({ url: z.string().optional() }).nullish(),
});
function pictures(data: unknown, query: string, limit: number) {
  const { images, results } = z
    .object({
      images: z.array(z.union([z.string(), picture])).nullish(),
      results: z.array(picture),
    })
    .parse(data);
  const found = new Map<string, WebImage>();
  function add(url: string | null | undefined, item?: z.infer<typeof picture>) {
    if (!url || url.length > 2048 || !isWebUrl(url) || found.has(url)) return;
    const thumb = typeof item?.thumbnail === 'string' ? item.thumbnail : item?.thumbnail?.src;
    const thumbnail = item?.thumbnail_src || thumb;
    const source = item?.url;
    found.set(url, {
      src: url,
      alt: (item?.description || item?.title || query).slice(0, 140),
      source: source && source !== url && isWebUrl(source) ? source : undefined,
      thumbnail: thumbnail && thumbnail !== url && isWebUrl(thumbnail) ? thumbnail : undefined,
    });
  }
  for (const item of images ?? []) {
    if (typeof item === 'string') add(item);
    else add(item.url, item);
  }
  for (const item of results) {
    add(item.img_src || item.image || item.properties?.url, item);
    if (item.url && /\.(?:jpe?g|png|webp|gif)(?:[?#]|$)/i.test(item.url)) add(item.url, item);
  }
  // 有些渠道没有独立图片字段，只在摘要中提供 Markdown 图片。
  if (!found.size) {
    for (const entry of results) {
      for (const match of (entry.content || entry.snippet || '').matchAll(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/gi)) {
        add(match[2], { title: match[1], url: entry.url });
      }
    }
  }
  return [...found.values()].slice(0, Math.min(limit, 8));
}
const article = z.object({
  title: z.string().nullish(),
  content: z.string().optional(),
  text: z.string().optional(),
  raw_content: z.string().optional(),
});
export class ReadPageError extends Error {}
function auth(c: SearchChannel): Record<string, string> {
  if (c.provider === 'exa') return { 'x-api-key': c.key };
  if (c.provider === 'brave') return { 'X-Subscription-Token': c.key };
  return c.key ? { Authorization: `Bearer ${c.key}` } : {};
}
function since(range: 'day' | 'week' | 'month' | 'year') {
  const date = new Date();
  if (range === 'year') date.setUTCFullYear(date.getUTCFullYear() - 1);
  else if (range === 'month') date.setUTCMonth(date.getUTCMonth() - 1);
  else date.setUTCDate(date.getUTCDate() - (range === 'day' ? 1 : 7));
  return date.toISOString();
}
async function searchProvider(c: SearchChannel, input: z.infer<typeof searchInput>, signal: AbortSignal) {
  const { query, limit = 8, domains, excludeDomains, timeRange } = input;
  const terms = [query];
  if (domains?.length) terms.push(`(${domains.map((host) => `site:${host}`).join(' OR ')})`);
  if (excludeDomains) terms.push(...excludeDomains.map((host) => `-site:${host}`));
  const post = (path: string, params: Record<string, unknown>) =>
    request(c.url + path, 'POST', auth(c), params, signal);
  const get = (path: string, params: URLSearchParams) =>
    request(`${c.url}${path}?${params}`, 'GET', auth(c), undefined, signal);
  let data: unknown;
  switch (c.provider) {
    case 'tavily':
      data = await post('/search', {
        query,
        max_results: limit,
        time_range: timeRange,
        include_domains: domains,
        exclude_domains: excludeDomains,
        include_images: input.images,
        include_image_descriptions: input.images,
      });
      break;
    case 'exa':
      data = await post('/search', {
        query,
        numResults: limit,
        contents: { highlights: true },
        includeDomains: domains,
        excludeDomains,
        startPublishedDate: timeRange && since(timeRange),
      });
      break;
    case 'deepseek': {
      if (timeRange) terms.push(`after:${since(timeRange).slice(0, 10)}`);
      const text = terms.join(' ');
      if ([...text].length > 128) throw new Error('DeepSeek 搜索词与过滤条件合计不能超过 128 个字符');
      data = await post('/v1/tools/search', { query: text, count: limit });
      break;
    }
    case 'brave': {
      const params = new URLSearchParams({ q: terms.join(' '), count: String(limit) });
      if (timeRange) params.set('freshness', { day: 'pd', week: 'pw', month: 'pm', year: 'py' }[timeRange]);
      data = input.images
        ? await get('/res/v1/images/search', params)
        : z.object({ web: list }).parse(await get('/res/v1/web/search', params)).web;
      break;
    }
    case 'searxng': {
      const params = new URLSearchParams({ q: terms.join(' '), format: 'json' });
      if (timeRange) params.set('time_range', timeRange);
      if (input.images) params.set('categories', 'images');
      data = await get('/search', params);
      break;
    }
  }
  return data;
}
export async function search(c: SearchChannel, input: z.infer<typeof searchInput>, signal: AbortSignal) {
  const { query, limit = 8 } = input;
  const data = await searchProvider(c, input, signal);
  const images = input.images ? pictures(data, query, limit) : undefined;
  if (images && (c.provider === 'brave' || c.provider === 'searxng')) {
    const results = images.flatMap((image) => (image.source ? [{ title: image.alt, url: image.source }] : []));
    return { results, images };
  }
  const results = list
    .parse(data)
    .results.slice(0, limit)
    .map((item) => ({
      title: item.title,
      url: item.url,
      snippet: (item.highlights?.join('\n') ?? item.summary ?? item.snippet ?? item.description ?? item.content)?.slice(
        0,
        900
      ),
      publishedAt: item.publishedDate ?? item.date ?? item.page_age ?? item.published_date ?? undefined,
    }));
  return { results, images };
}
export async function readPage(c: SearchChannel, url: string, signal: AbortSignal) {
  const post = (path: string, params: Record<string, unknown>) =>
    request(c.url + path, 'POST', auth(c), params, signal);
  let doc: z.infer<typeof article> | undefined;
  const pages = z.object({ results: z.array(article) });
  switch (c.provider) {
    case 'deepseek':
      doc = article.parse(await post('/v1/tools/fetch', { url }));
      break;
    case 'tavily':
      doc = pages.parse(await post('/extract', { urls: [url], format: 'markdown' })).results[0];
      break;
    case 'exa':
      doc = pages.parse(await post('/contents', { ids: [url], text: true })).results[0];
      break;
    default:
      throw new ReadPageError('当前渠道不支持提取正文');
  }
  const body = doc?.raw_content ?? doc?.text ?? doc?.content;
  if (!body?.trim()) throw new ReadPageError('没有获取到网页正文');
  const chars = Array.from(body);
  return { url, title: doc?.title, content: chars.slice(0, 16000).join(''), truncated: chars.length > 16000 };
}
