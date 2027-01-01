import { isImageType, localImageId, maxImages } from '@shared/media/images.ts';
import { request } from '../api/index.ts';
import type { Branch, Pane } from '../workbench/Desktop.tsx';
import type { Material } from '../workbench/References.tsx';
import {
  groupVolumes,
  attachmentLimit,
  prepareDocument,
  type InputFile,
  type LocalDocument,
} from '../workbench/documents.ts';
import { storeDocuments, storeImages, type useComposer } from './useComposer.ts';

type Composer = ReturnType<typeof useComposer>;

export async function attachFiles(pick: () => InputFile[] | Promise<InputFile[]>, composer: Composer) {
  const { documents } = composer;
  const photos: File[] = [];
  const docs: LocalDocument[] = [];
  for (const file of groupVolumes(await pick())) {
    if (file instanceof File && isImageType(file.type)) photos.push(file);
    else {
      if (docs.length + documents.length >= attachmentLimit())
        throw new Error(`每条消息最多添加 ${attachmentLimit()} 份资料。`);
      docs.push(await prepareDocument(file));
    }
  }
  await composer.addAttachments(photos, docs);
}

export async function prepareMessage(
  input: string,
  references: { title: string; body: string }[],
  quotes: Material[],
  { images, documents }: Composer
) {
  if (images.length > maxImages) throw new Error(`每条消息最多发送 ${maxImages} 张图片。`);
  const cited = references.map((v) => '【引用：' + v.title + '】\n' + v.body.replace(/^/gm, '> '));
  const body = [...cited, input].filter(Boolean).join('\n\n');
  if (references.some((v) => !v.body.trim())) throw new Error('请移除空引用或填写引用内容。');
  if (body.length > 30000) throw new Error('正文与引用合计不能超过 30000 个字符，请减少引用或分段发送。');
  const assets = references.flatMap((v) =>
    Array.from(v.body.matchAll(/!\[[^\]]*\]\(([^()\s]+)\)/g), (match) => localImageId(match[1])).filter(
      (id) => id !== undefined
    )
  );
  const saved = [...new Set([...(await storeImages(images)), ...assets])];
  if (saved.length > maxImages) throw new Error(`引用与附件中的图片合计不能超过 ${maxImages} 张。`);
  const attached = [
    ...new Map(
      [
        ...(await storeDocuments(documents)),
        ...quotes.flatMap((m) => (m.original?.document ? [m.original.document] : [])),
      ].map((d) => [d.id, d])
    ).values(),
  ];
  if (attached.length > attachmentLimit()) throw new Error(`每条消息最多发送 ${attachmentLimit()} 份资料。`);
  return { text: body, images: saved, documents: attached };
}

export async function createBranch(
  origin: NonNullable<Pane['origin']>,
  key: string,
  title: string,
  first: Omit<import('@shared/chat/requests.ts').SendRequest, 'id' | 'leafId'>,
  created: () => void
) {
  try {
    return await request<Branch & { recovered?: boolean }>('branches', { ...origin, id: key, title, first });
  } finally {
    created();
  }
}
