import type { InternalMessage } from '../../a-base-agent/src/agent/index.ts';
import { imageSrc, type Part } from '../../shared/contracts.ts';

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

export function parts(messages: InternalMessage[]) {
  const result: Part[] = [];
  const imageIds: string[] = [];
  const images = new Map<string, { src: string; alt: string }>();
  const queries = new Map<string, string>();
  let number = 0;
  for (const m of messages) {
    if (m.reference) continue;
    if (m.role === 'user') {
      const { text, images: uploads } = userContent(m);
      for (const id of uploads) {
        imageIds.push(id);
        images.set(id, { src: imageSrc(id), alt: `图 ${++number} · 上传` });
      }
      if (text || uploads.length) result.push({ type: 'user', text, messageId: m.id, images: uploads });
      continue;
    }
    const searching =
      m.role === 'assistant' && m.content.some((b) => b.type === 'tool_call' && b.name === 'web_search');
    for (const block of m.content) {
      if (block.type === 'text' && m.role === 'assistant' && block.text) {
        result.push({ type: 'assistant', text: block.text, searchStep: searching });
      }
      if (block.type === 'tool_call' && block.name === 'web_search' && typeof block.input.query === 'string') {
        queries.set(block.id, block.input.query);
      }
      if (block.type !== 'tool_result') continue;
      const text = block.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      if (block.isError) {
        if (text.startsWith(`Tool "${block.toolName}" execution was denied by user.`)) continue;
        result.push({ type: 'error', text: text.slice(0, 240) });
        continue;
      }
      if (block.toolName === 'web_read') continue;
      try {
        const data = JSON.parse(text);
        if (block.toolName === 'web_search' && Array.isArray(data.results)) {
          result.push({
            type: 'sources',
            items: data.results,
            query: queries.get(block.toolCallId),
            images: data.images,
          });
        }
        if (block.toolName.startsWith('image_') && data.src) {
          if (!data.imageId) {
            result.push({ type: 'image', src: data.src, alt: '仅供查看' });
            continue;
          }
          number = data.imageNumber ?? number + 1;
          const image = { src: data.src, alt: `图 ${number}` };
          const source = images.get(data.sourceImageId);
          imageIds.push(data.imageId);
          images.set(data.imageId, image);
          result.push({ type: 'image', ...image, alt: source ? `${image.alt} · 基于${source.alt}修改` : image.alt });
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        result.push({ type: 'error', text: '工具结果不完整，无法展示。' });
      }
    }
  }
  return { result, images, imageIds };
}
