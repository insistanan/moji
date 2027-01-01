import { createContext, useContext } from 'react';
import { memo, useRef, useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import type { ExtraProps } from 'react-markdown';
import type { Element } from 'hast';
import { ArrowUpRight, ChevronLeft, ChevronRight, Expand, ImageOff, RotateCw, X } from 'lucide-react';
import { imagePrefix, imageSrc, localImageId, type WebImage } from '@shared/media/images.ts';
import { AnswerContext, Clip } from './Clip.tsx';
import { webUrl } from '@shared/urls.ts';
import { useDialog } from '../ui/useDialog.ts';

// 系统剪贴板通常只支持一个位图，纯图片消息有多张时按顺序合并。
export async function copyPictures(ids: string[]) {
  const pictures = await Promise.all(
    ids.map(async (id) => {
      const image = new Image();
      image.src = imageSrc(id);
      await image.decode();
      return image;
    })
  );
  const canvas = document.createElement('canvas');
  const width = Math.max(...pictures.map((p) => p.naturalWidth));
  const height = pictures.reduce((sum, p) => sum + p.naturalHeight, 0);
  const scale = Math.min(1, 8192 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建图片');
  ctx.scale(scale, scale);
  let y = 0;
  for (const image of pictures) {
    ctx.drawImage(image, 0, y);
    y += image.naturalHeight;
  }
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('无法复制图片'))))
  );
}

function Viewer({ items, initial, close }: { items: WebImage[]; initial: number; close: () => void }) {
  const dialog = useDialog();
  const touch = useRef(0);
  const [index, select] = useState(initial);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const item = items[index];
  function move(delta: number) {
    if (items.length < 2) return;
    select((index + delta + items.length) % items.length);
    setFailed(false);
    setZoom(false);
  }
  return createPortal(
    <dialog
      className="photo-viewer"
      aria-label="图片预览"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          move(e.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
    >
      <button type="button" className="icon photo-close" aria-label="关闭预览" onClick={close}>
        <X />
      </button>
      <div
        className="photo-stage"
        key={item.src}
        data-zoom={zoom}
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
        onTouchStart={(e) => {
          touch.current = e.touches[0].clientX;
        }}
        onTouchEnd={(e) => {
          const delta = e.changedTouches[0].clientX - touch.current;
          if (!zoom && Math.abs(delta) > 60) move(delta < 0 ? 1 : -1);
        }}
      >
        {failed && !item.thumbnail ? (
          <span>原图无法加载</span>
        ) : (
          <img
            alt={item.alt}
            referrerPolicy="no-referrer"
            src={failed ? item.thumbnail : item.src}
            onError={() => setFailed(true)}
            onClick={() => setZoom(!zoom)}
          />
        )}
      </div>
      {items.length > 1 && (
        <>
          <button className="icon photo-back" aria-label="上一张" onClick={() => move(-1)}>
            <ChevronLeft />
          </button>
          <button className="icon photo-next" aria-label="下一张" onClick={() => move(1)}>
            <ChevronRight />
          </button>
        </>
      )}
      <div className="photo-meta">
        {items.length > 1 && (
          <small>
            {index + 1} / {items.length}
          </small>
        )}
        <span>{failed && item.thumbnail ? '原图无法加载，当前为缩略图' : item.alt}</span>
        {item.source && (
          <a href={item.source} target="_blank" rel="noreferrer">
            来源 <ArrowUpRight />
          </a>
        )}
        <a href={item.src} target="_blank" rel="noreferrer">
          打开原图 <ArrowUpRight />
        </a>
      </div>
    </dialog>,
    document.body
  );
}

export const RemotePictures = createContext(true);
export function Photo({
  item,
  items,
  index = 0,
  caption,
}: {
  item: WebImage;
  items?: WebImage[];
  index?: number;
  caption?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<'loading' | 'ready' | 'broken'>('loading');
  const [useOriginal, setOriginal] = useState(false);
  const src = useOriginal ? item.src : item.thumbnail || item.src;
  const showRemote = useContext(RemotePictures);
  if (!showRemote && !item.src.startsWith(imagePrefix))
    return (
      <span className="photo-failed" data-original={item.src} data-source={item.source} data-alt={item.alt}>
        <a href={item.src} target="_blank" rel="noreferrer">
          {item.alt} · 网络图片
        </a>
      </span>
    );
  if (state === 'broken')
    return (
      <span className="photo-failed" data-original={item.src} data-source={item.source} data-alt={item.alt}>
        <ImageOff />
        <span>{item.alt} · 加载失败</span>
        <button
          type="button"
          onClick={() => {
            setOriginal(false);
            setState('loading');
          }}
        >
          <RotateCw />
          重试
        </button>
        <a target="_blank" rel="noreferrer" href={item.source || item.src}>
          查看来源 <ArrowUpRight />
        </a>
      </span>
    );
  return (
    <>
      <button
        type="button"
        className="artwork"
        data-state={state}
        onClick={() => setOpen(true)}
        aria-label={`放大图片：${item.alt}`}
      >
        <img
          key={src}
          src={src}
          alt={item.alt}
          data-original={item.src}
          data-source={item.source}
          referrerPolicy="no-referrer"
          decoding="async"
          loading="lazy"
          onLoad={() => setState('ready')}
          onError={() => {
            if (src !== item.src) setOriginal(true);
            else setState('broken');
          }}
        />
        {caption && <span>{item.alt}</span>}
        <Expand />
      </button>
      {open && <Viewer initial={index} items={items ?? [item]} close={() => setOpen(false)} />}
    </>
  );
}

// Wikimedia 原图可能有数十 MB；正文先用标准缩略图，预览始终指向原地址。
function thumbnailFor(url: URL) {
  if (url.hostname !== 'upload.wikimedia.org') return;
  const file = /^\/wikipedia\/commons\/([a-f0-9]\/([a-f0-9]{2})\/([^/]+\.(?:jpe?g|png)))$/i.exec(url.pathname);
  if (file) return `https://upload.wikimedia.org/wikipedia/commons/thumb/${file[1]}/960px-${file[3]}`;
}
function markdownPhoto(src: unknown, alt: unknown, href?: unknown) {
  if (typeof src === 'string' && localImageId(src) !== undefined) {
    return { src, alt: (typeof alt === 'string' && alt) || '图片', thumbnail: undefined, source: undefined };
  }
  const url = typeof src === 'string' && webUrl(src.startsWith('//') ? `https:${src}` : src);
  if (!url) return;
  const source = typeof href === 'string' ? webUrl(href)?.href : undefined;
  const title = typeof alt === 'string' && alt.trim() ? alt.trim() : '图片';
  return { src: url.href, alt: title, thumbnail: thumbnailFor(url), source };
}
export function MarkdownImage({ src, alt, node }: ComponentProps<'img'> & ExtraProps) {
  const item = markdownPhoto(src, alt);
  if (!item)
    return (
      <span className="photo-failed">
        <ImageOff />
        {alt || '图片'} · 图片地址无效
      </span>
    );
  return (
    <Clip
      inline
      kind="image" media={item}
      source={`![${item.alt.replace(/[\[\]]/g, '')}](${item.src})`}
      offset={node?.position?.start.offset}
      title={item.alt}
      keywords={new URL(item.src, location.href).hostname}
    >
      <Photo key={item.src} item={item} />
    </Clip>
  );
}

function figurePhoto(node: Element) {
  const image = node.tagName === 'a' ? node.children[0] : node;
  if (image?.type !== 'element' || image.tagName !== 'img') return;
  const photo = markdownPhoto(image.properties.src, image.properties.alt, node.properties.href);
  if (photo) return { ...photo, offset: image.position?.start.offset };
}
export function MarkdownFigure({ node, children }: ComponentProps<'figure'> & ExtraProps) {
  const photos = node?.children.map((child) => (child.type === 'element' ? figurePhoto(child) : undefined)) ?? [];
  const items = photos.filter((item) => item !== undefined);
  if (!items.length || items.length !== photos.length) return <figure className="prose-photos">{children}</figure>;
  return (
    <figure className={items.length > 1 ? 'prose-photos grouped' : 'prose-photos'} data-count={items.length}>
      {items.map((item, index) => (
        <Clip
          inline
          kind="image" media={item}
          source={`![${item.alt.replace(/[\[\]]/g, '')}](${item.src})`}
          key={`${item.offset}:${item.src}`}
          offset={item.offset}
          title={item.alt}
          keywords={new URL(item.src, location.href).hostname}
        >
          <Photo item={item} items={items} index={index} />
        </Clip>
      ))}
    </figure>
  );
}

export function Gallery({ items, uploads = false }: { items: WebImage[]; uploads?: boolean }) {
  const [expanded, expand] = useState(false);
  const shown = expanded || uploads ? items : items.slice(0, 4);
  return (
    <span
      className={`photo-grid ${uploads ? 'uploaded' : 'found'}`}
      data-count={shown.length}
      data-collapsed={shown.length < items.length}
    >
      {items.map((item, index) => (
        <Clip
          inline
          kind="image" media={item}
          source={`![${item.alt.replace(/[\[\]]/g, '')}](${item.src})`}
          offset={index + 1}
          key={`${index}:${item.src}`}
          title={item.alt}
          keywords={item.source}
        >
          <Photo item={item} items={items} index={index} />
        </Clip>
      ))}
      {!uploads && items.length > 4 && (
        <button className="more-photos" onClick={() => expand(!expanded)}>
          {expanded ? '收起图片' : `查看全部 ${items.length} 张图片`}
        </button>
      )}
    </span>
  );
}

export const UserPictures = memo(
  function UserPictures({ images, identity }: { images: string[]; identity: string }) {
    return (
      <AnswerContext.Provider value={{ identity, live: false }}>
        <Gallery uploads items={images.map((id, index) => ({ src: imageSrc(id), alt: `上传图片 ${index + 1}` }))} />
      </AnswerContext.Provider>
    );
  },
  (a, b) => a.identity === b.identity && a.images.join() === b.images.join()
);
