import type {
  ContentBlock,
  ContextPolicy,
  ImageAttachment,
  InternalMessage,
  ToolResultPart,
} from '#agent/protocol/types.ts';
import { isUserInputMessage } from '#agent/protocol/types.ts';
import { isEphemeralMessage } from './ephemeral-messages.ts';
import { ImageSourceError, type MediaStore, ModelImages, readImageData } from './model-images.ts';
import { ImageBudget, IMAGE_OVER_BUDGET } from './image-policy.ts';

export function userContentBlocks(text: string, attachments: ImageAttachment[] = []): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (text.trim()) {
    blocks.push({ type: 'text', text });
  }
  for (const att of attachments) {
    if (att.blobId || att.data) {
      blocks.push({ ...att, type: 'image' });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '请查看附带的图片。' });
  }
  return blocks;
}

type ImageBlock = Extract<ToolResultPart, { type: 'image' }>;

/** 只有原图会进入消息存档；缩放在模型请求的副本上执行。 */
export function externalizeImage(image: ImageAttachment, store: MediaStore): ImageAttachment {
  const { data, ...original } = image;
  return data ? { ...original, ...store.saveBase64(image.mimeType, data) } : original;
}

export function externalizeContentBlocks(blocks: ContentBlock[], store?: MediaStore): ContentBlock[] {
  if (!store) {
    return blocks;
  }
  return blocks.map((block) => {
    if (block.type === 'image') {
      return { ...externalizeImage(block, store), type: 'image' };
    }
    if (block.type === 'tool_result') {
      return { ...block, content: externalizeToolResultParts(block.content, store) };
    }
    return block;
  });
}

export function externalizeToolResultParts(parts: ToolResultPart[], store?: MediaStore): ToolResultPart[] {
  if (!store) {
    return parts;
  }
  return parts.map((part) => (part.type === 'image' ? { ...externalizeImage(part, store), type: 'image' } : part));
}

export function measureModelImages(messages: InternalMessage[]) {
  let imageCount = 0;
  let imageBytesTotal: number | undefined = 0;
  for (const message of messages) {
    for (const block of message.content) {
      for (const part of block.type === 'tool_result' ? block.content : [block]) {
        if (part.type === 'image') {
          imageCount++;
          const size = part.data ? Buffer.byteLength(part.data, 'base64') : part.sizeBytes;
          imageBytesTotal = size === undefined || imageBytesTotal === undefined ? undefined : imageBytesTotal + size;
        }
      }
    }
  }
  return { imageCount, imageBytes: imageBytesTotal };
}

interface ProjectionOptions {
  imageInput?: boolean;
  contextWindow?: number;
  policy?: ContextPolicy;
  images?: ModelImages;
  /** 钩子拿到的资料已被包装成 user 消息，不能再按角色判断历史回合。 */
  userInputIds?: ReadonlySet<string>;
}

/** 新消息优先，先确定可发送的副本，再读取二进制。工具结果的顺序、配对和文字引用保持不变。 */
export async function projectImagesForModel(
  messages: InternalMessage[],
  options: ProjectionOptions
): Promise<InternalMessage[]> {
  const { images = new ModelImages() } = options;
  const budget = new ImageBudget(options.policy);
  async function project(image: ImageBlock, failed = false): Promise<ToolResultPart> {
    if (image.displayOnly) {
      return { type: 'text', text: '[图片仅供展示，未提供画面]' };
    }
    if (failed || options.imageInput === false) {
      return { type: 'text', text: failed ? '[工具失败，图片已省略]' : '[当前模型已禁用图片输入]' };
    }
    const reason = budget.omission();
    if (reason) {
      return { type: 'text', text: reason };
    }
    try {
      const source = await images.prepare(image);
      return budget.consume(source) ? { ...source, type: 'image' } : { type: 'text', text: IMAGE_OVER_BUDGET };
    } catch (error) {
      if (!(error instanceof ImageSourceError) || !budget.isHistory) {
        throw error;
      }
      return { type: 'text', text: '[这张历史图片已缺失或损坏，无法查看。如需分析，请重新提供原图。]' };
    }
  }
  async function projectToolImages(block: Extract<ContentBlock, { type: 'tool_result' }>) {
    const content = block.content.slice();
    for (let k = content.length - 1; k >= 0; k--) {
      const part = content[k];
      if (part.type === 'image') {
        content[k] = await project(part, block.isError);
      }
    }
    return { ...block, content };
  }
  const projected = messages.slice();
  for (let i = projected.length - 1; i >= 0; i--) {
    const message = projected[i];
    if (message.role === 'assistant') {
      budget.passResponse(message, options.contextWindow);
    }
    let copy: ContentBlock[] | undefined;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j];
      if (block.type === 'image') {
        copy ??= message.content.slice();
        copy[j] = await project(block);
      } else if (block.type === 'tool_result' && block.content.some((part) => part.type === 'image')) {
        copy ??= message.content.slice();
        copy[j] = await projectToolImages(block);
      }
    }
    if ((options.userInputIds?.has(message.id) ?? isUserInputMessage(message)) && !isEphemeralMessage(message)) {
      budget.passUserInput();
    }
    if (copy) {
      projected[i] = { ...message, content: copy };
    }
  }
  return projected;
}

/** 只回填已通过投影的图片，缺失的 blob 必须显式报错。 */
export function hydrateMessagesForModel(
  messages: InternalMessage[],
  store?: MediaStore,
  images?: ModelImages
): InternalMessage[] {
  function hydrate(image: ImageBlock): ImageBlock {
    const hydrated = image.data ? image : { ...image, data: readImageData(image, store) };
    images?.rememberHydrated(hydrated);
    return hydrated;
  }
  if (!store && !images) {
    return messages;
  }
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      if (block.type === 'image') {
        return hydrate(block);
      }
      if (block.type === 'tool_result') {
        return { ...block, content: block.content.map((part) => (part.type === 'image' ? hydrate(part) : part)) };
      }
      return block;
    }),
  }));
}
