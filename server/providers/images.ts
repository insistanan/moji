import { z } from 'zod';
import type { BlobStore } from '../../a-base-agent/src/agent/index.ts';
import { imageSrc } from '../../shared/contracts.ts';
import { connections } from '../config.ts';
import { isWebUrl, request } from './http.ts';

export const generation = z.object({
  prompt: z.string().trim().min(1).max(16000),
  size: z.enum(['1024x1024', '1536x1024', '1024x1536']).optional(),
});
export const edit = generation.extend({ imageId: z.string().min(1) });
const response = z.object({
  data: z
    .array(z.object({ b64_json: z.string().min(1).optional(), url: z.string().refine(isWebUrl).optional() }))
    .min(1),
});

export async function makeImage(
  input: z.infer<typeof generation> | z.infer<typeof edit>,
  blobs: BlobStore,
  signal: AbortSignal
) {
  const c = connections().image;
  if (!c) throw new Error('请先连接图片服务');
  const root = new URL(c.url).pathname === '/' ? `${c.url}/v1` : c.url;
  const fields = { model: c.model, prompt: input.prompt, ...(input.size && { size: input.size }) };
  let body: FormData | Record<string, unknown> = fields;
  let route = 'generations';
  if ('imageId' in input) {
    const source = blobs.readBuffer(input.imageId);
    if (!source) throw new Error('原图文件不存在，请选择当前对话中可编辑的图片。');
    route = 'edits';
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('image', new Blob([new Uint8Array(source.buffer)], { type: source.mimeType }), input.imageId);
    body = form;
  }
  const raw = await request(`${root}/images/${route}`, 'POST', { Authorization: `Bearer ${c.key}` }, body, signal);
  const [image] = response.parse(raw).data;
  if (image.b64_json) {
    const bytes = Buffer.from(image.b64_json.slice(0, 24), 'base64');
    const mime =
      bytes[0] === 137
        ? 'image/png'
        : bytes[0] === 255
          ? 'image/jpeg'
          : bytes.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : '';
    if (!mime) throw new Error('图片服务未返回 PNG、JPEG 或 WebP 图片');
    const { blobId } = blobs.saveBase64(mime, image.b64_json);
    return { imageId: blobId, src: imageSrc(blobId) };
  }
  if (!image.url) throw new Error('图片服务没有返回图片数据或地址');
  return { src: image.url };
}
