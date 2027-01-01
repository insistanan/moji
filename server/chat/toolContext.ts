import { z } from 'zod';
import type { InternalMessage } from '@agent/host.ts';
import { imageSrc, type WebImage } from '@shared/media/images.ts';
import type { Source } from '@shared/chat/messages.ts';

const searchResult = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      snippet: z.string().optional(),
      publishedAt: z.string().optional(),
    })
  ),
  images: z.array(z.object({ src: z.string(), alt: z.string(), source: z.string().optional() })).optional(),
});
const pageResult = z.object({
  url: z.string(),
  title: z.string().nullish(),
  content: z.string(),
  truncated: z.boolean(),
});
const historyBudget = 12000;

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '');
  const end = Math.max(head.lastIndexOf('。'), head.lastIndexOf('\n'), head.lastIndexOf('. '));
  return (end >= limit * 0.7 ? head.slice(0, end + 1) : head).trimEnd() + '…';
}

// 同一网址可能按不同搜索词返回不同段落，只有内容也相同时才省略。
function searchContext(data: z.infer<typeof searchResult>, current: boolean, seen: Set<string>) {
  const limit = current ? Math.min(420, Math.floor(2800 / Math.max(1, data.results.length))) : 100;
  const results: Source[] = [];
  const images: WebImage[] = [];
  for (const item of data.results) {
    const snippet = item.snippet?.replace(/\s+/g, ' ').trim();
    const row = { ...item, snippet: snippet && snippet !== item.title ? excerpt(snippet, limit) : undefined };
    const key = JSON.stringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(row);
  }
  // 缩略图仅用于界面，模型仍能使用原图直链和来源。
  for (const image of data.images ?? []) {
    const key = JSON.stringify(image);
    if (seen.has(key)) continue;
    seen.add(key);
    images.push(image);
  }
  const repeated = data.results.length - results.length + (data.images?.length ?? 0) - images.length;
  return JSON.stringify({ results, images: data.images && images, repeated: repeated || undefined });
}

function pageContext(data: unknown, text: string, current: boolean, seen: Set<string>) {
  const parsed = pageResult.safeParse(data);
  if (!parsed.success) return text;
  const page = parsed.data;
  if (!current && page.content.length > 800) {
    page.content = excerpt(page.content, 800);
    page.truncated = true;
  }
  const key = JSON.stringify(page);
  if (seen.has(key)) return JSON.stringify({ url: page.url, repeated: true });
  seen.add(key);
  return key;
}
function compact(name: string, text: string, current: boolean, seen: Set<string>) {
  if (name === 'export_html' && current) return text;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    if (name === 'export_html' && error instanceof SyntaxError) return '{"export":"历史材料已省略"}';
    // 底座截断提示和旧版非 JSON 结果要原样传递，不能误报为无搜索结果。
    if (error instanceof SyntaxError) return text;
    throw error;
  }
  if (name === 'web_search') {
    const parsed = searchResult.safeParse(data);
    return parsed.success ? searchContext(parsed.data, current, seen) : text;
  }
  if (name === 'web_read') return pageContext(data, text, current, seen);
  if (name === 'export_html') {
    if (!data || typeof data !== 'object') return '{}';
    const summary: Record<string, unknown> = {};
    for (const key of ['exportId', 'version', 'state', 'points', 'sourceSet', 'nextCursor', 'total']) {
      if (key in data) summary[key] = (data as Record<string, unknown>)[key];
    }
    return JSON.stringify(summary);
  }
  if (name === 'image_generate' || name === 'image_edit') {
    if (
      data &&
      typeof data === 'object' &&
      'imageId' in data &&
      typeof data.imageId === 'string' &&
      'src' in data &&
      data.src === imageSrc(data.imageId)
    ) {
      return JSON.stringify({ ...data, src: undefined });
    }
  }
  return text;
}

// 只改本次模型请求的副本。历史网页资料从近到远分配预算，不拆开 JSON 或删除工具配对。
export function projectToolContext(messages: InternalMessage[], runId: string): InternalMessage[] {
  const projected = messages.slice();
  const currentSeen = new Set<string>();
  let historySeen = new Set<string>();
  let remaining = historyBudget;
  let reading = 48000,
    pictures = 6;
  const excerpts = new Set<string>();
  function project(index: number, current: boolean) {
    const message = messages[index];
    const content = message.content.map((block) => {
      if (block.type !== 'tool_result' || block.isError) return block;
      if (block.toolName === 'read') {
        const text = block.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
        const photos = block.content.filter((p) => p.type === 'image').length;
        if (!current || text.length > reading || photos > pictures || excerpts.has(text))
          return { ...block, content: [{ type: 'text' as const, text: '此前的附件内容已省略，需要时可重新读取。' }] };
        excerpts.add(text);
        reading -= text.length;
        pictures -= photos;
        return block;
      }
      if (block.content.length !== 1) return block;
      const part = block.content[0];
      if (part.type !== 'text') return block;
      const historicalWeb = !current && (block.toolName === 'web_search' || block.toolName === 'web_read');
      let text: string;
      if (historicalWeb) {
        // 整组放不下时，不让未发出的记录影响后续去重。
        const seen = new Set(historySeen);
        text = compact(block.toolName, part.text, false, seen);
        if (text.length <= remaining) {
          remaining -= text.length;
          historySeen = seen;
        } else {
          text = '{"omitted":"历史网页资料已省略"}';
        }
      } else {
        text = compact(block.toolName, part.text, current, currentSeen);
      }
      if (text === part.text) return block;
      return { ...block, content: [{ ...part, text }] };
    });
    projected[index] = { ...message, content };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool' && messages[i].runId !== runId) project(i, false);
  }
  // 当前运行的附件优先保留最近结果，不让早期的长摘录挤掉最新一页。
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool' && messages[i].runId === runId) project(i, true);
  }
  return projected;
}
