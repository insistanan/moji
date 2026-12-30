import { imageTypes, maxImageBytes } from '../../../shared/contracts.ts';
import { webUrl } from '../../../shared/urls.ts';
import { api, request } from '../api.ts';
import type { Material } from './References.tsx';

export async function importImage(file: File): Promise<Material> {
  const { blobId } = await api.upload(file);
  return { title: file.name, category: '图片', body: `![图片](/api/images/${blobId})` };
}

export async function storeOriginal(file: File) {
  const raw = new File([file], file.name, { type: 'application/octet-stream' });
  return request<{ id: string; name: string }>('originals?name=' + encodeURIComponent(file.name), raw);
}

export async function localCopy(m: Material) {
  const matches = [...m.body.matchAll(/!\[[^\]\n]*\]\((https?:\/\/[^\s)]+)\)/gi)];
  const urls = [...new Set(matches.map((match) => match[1]))];
  if (!urls.length || !confirm(`向原网站请求 ${urls.length} 张图片并保存本地副本？取消则只收藏链接。`)) return m;
  const local = new Map<string, string>();
  for (const src of urls) {
    const url = webUrl(src);
    if (!url) throw new Error('图片地址无效，未收藏。');
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok || !response.body) throw new Error('无法读取网络图片。');
    const type = imageTypes.find((t) => t === response.headers.get('content-type')?.split(';')[0]);
    if (!type) throw new Error('只支持 PNG、JPEG、WebP 和 GIF 图片。');
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxImageBytes) {
        await reader.cancel();
        throw new Error('图片超过 10 MB。');
      }
      chunks.push(new Uint8Array(value));
    }
    const { blobId } = await api.upload(new File(chunks, 'photo', { type }));
    local.set(src, '/api/images/' + blobId);
  }
  let body = m.body;
  for (const match of matches.reverse()) {
    const index = match.index!;
    body =
      body.slice(0, index) + match[0].replace(match[1], local.get(match[1])!) + body.slice(index + match[0].length);
  }
  return { ...m, body };
}
