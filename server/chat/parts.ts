import { attached } from './documents.ts';
import type { DocumentHandle } from '@shared/documents.ts';
import type { InternalMessage } from '@agent/host.ts';
import { imageSrc } from '@shared/media/images.ts';
import type { Part } from '@shared/chat/messages.ts';
import type { ExportCard } from '@shared/export/protocol.ts';

export function userContent(message: InternalMessage) {
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  const images: string[] = [];
  for (const block of message.content) {
    if (block.type !== 'image') continue;
    if (!block.blobId) throw new Error('对话图片缺少本地文件标识。');
    images.push(block.blobId);
  }
  return { text, images };
}

// 运行时异常会带英文前缀；网页正文缺失是搜索中的常见分支，交给模型换来源处理。
function toolError(name: string, text: string) {
  if (text.startsWith(`Tool "${name}" execution was denied by user.`)) return;
  const message = text.replace(/^Tool execution threw error: /, '');
  if (name === 'web_read' && message === '没有获取到网页正文') return;
  return message.slice(0, 240);
}

type ToolResult = Extract<InternalMessage['content'][number], { type: 'tool_result' }>;
function attachReadings(question: Part | undefined, block: ToolResult, text: string, node: string) {
  const data = JSON.parse(text);
  if (!question) return;
  if (block.toolName === 'read' && question.type === 'user' && Array.isArray(data?.results)) {
    for (const result of data.results) {
      if (typeof result?.id !== 'string' || typeof result.path !== 'string' || result.pending) continue;
      const { id, path, line, version } = result;
      const page = result.page ?? (version && typeof result.outline === 'string' ? 1 : undefined);
      if (!Number.isInteger(page)) continue;
      const content = result.excerpt ?? (version ? result.text ?? result.outline : undefined);
      const excerpt = typeof content === 'string' ? content.slice(0, 800) + (content.length > 800 ? '…' : '') : undefined;
      const locations = (question.locations ??= []);
      const source = result.view === 'source';
      if (!locations.some((l) => l.id === id && l.path === path && l.page === page && l.line === line &&
        l.source === source && l.version === version && l.excerpt === excerpt))
        locations.push({ id, path, page, line, source, version, excerpt });
    }
  }
  if (block.toolName === 'web_read' && typeof data?.url === 'string' && typeof data.content === 'string') {
    (question.readings ??= []).push({
      node,
      url: data.url,
      content: data.content,
      title: data.title || data.url,
      truncated: !!data.truncated,
    });
  }
}

export function parts(
  messages: InternalMessage[],
  handle?: (id: string) => DocumentHandle,
  exportCard?: (sessionId: string, runId: string, toolCallId: string) => ExportCard | undefined,
  sessionId = ''
) {
  let documents: DocumentHandle[] = [];
  const result: Part[] = [];
  const imageIds: string[] = [];
  const images = new Map<string, { src: string; alt: string }>();
  const queries = new Map<string, string>();
  let question: Part | undefined;
  let number = 0;
  function appendTool(block: ToolResult, m: InternalMessage, append: (part: Part) => void) {
    const text = block.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    if (block.toolName === 'export_html' && !block.isError) {
      if (typeof block.toolCallId !== 'string') return;
      const card = exportCard?.(sessionId, m.runId ?? '', block.toolCallId);
      if (card) append({ type: 'export', card });
      return;
    }
    if (block.isError) {
      const message = toolError(block.toolName, text);
      if (message) append({ type: 'error', text: message });
      return;
    }
    try {
      if (block.toolName === 'read' || block.toolName === 'web_read')
        return attachReadings(question, block, text, m.id);
      const data = JSON.parse(text);
      if (block.toolName === 'web_search' && Array.isArray(data.results)) {
        append({
          type: 'sources',
          items: data.results,
          query: queries.get(block.toolCallId),
          images: data.images,
        });
      }
      if (block.toolName.startsWith('image_') && data.src) {
        if (!data.imageId) {
          append({ type: 'image', src: data.src, alt: '仅供查看' });
          return;
        }
        number = data.imageNumber ?? number + 1;
        const image = { src: data.src, alt: `图 ${number}` };
        const source = images.get(data.sourceImageId);
        imageIds.push(data.imageId);
        images.set(data.imageId, image);
        append({ type: 'image', ...image, alt: source ? `${image.alt} · 基于${source.alt}修改` : image.alt });
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      append({ type: 'error', text: '工具结果不完整，无法展示。' });
    }
  }
  for (const m of messages) {
    if (m.reference) {
      const doc = attached(m);
      if (doc && handle) documents.push(handle(doc.id));
      continue;
    }
    const append = (part: Part) => result.push({ ...part, messageId: m.id, createdAt: m.createdAt });
    if (m.role === 'user') {
      const { text, images: uploads } = userContent(m);
      for (const id of uploads) {
        imageIds.push(id);
        images.set(id, { src: imageSrc(id), alt: `图 ${++number} · 上传` });
      }
      if (text || uploads.length) {
        append({ type: 'user', text, images: uploads, documents: documents.length ? documents : undefined });
        documents = [];
        question = result.at(-1);
      }
      continue;
    }
    const searching =
      m.role === 'assistant' && m.content.some((b) => b.type === 'tool_call' && b.name === 'web_search');
    for (const block of m.content) {
      if (block.type === 'text' && m.role === 'assistant' && block.text) {
        append({ type: 'assistant', text: block.text, searchStep: searching });
      }
      if (block.type === 'tool_call' && block.name === 'web_search' && typeof block.input.query === 'string') {
        queries.set(block.id, block.input.query);
      }
      if (block.type === 'tool_result') appendTool(block, m, append);
    }
  }
  return { result, images, imageIds };
}
