import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { imageSrc } from '../../../shared/contracts.ts';
import { Photo } from '../reading/Pictures.tsx';
import type { DraftImage } from './useComposer.ts';

function DraftPhoto({ image, index }: { image: DraftImage; index: number }) {
  const [local, setLocal] = useState<string>();
  useEffect(() => {
    if (typeof image === 'string') return;
    const url = URL.createObjectURL(image);
    setLocal(url);
    return () => URL.revokeObjectURL(url);
  }, [image]);
  const src = typeof image === 'string' ? imageSrc(image) : local;
  return src && <Photo key={src} item={{ src, alt: typeof image === 'string' ? `图片 ${index + 1}` : image.name }} />;
}
export function AttachmentTray({
  images,
  remove,
  disabled,
}: {
  images: DraftImage[];
  remove?: (i: number) => void;
  disabled?: boolean;
}) {
  if (!images.length) return null;
  return (
    <div className="attachment-tray">
      {images.map((image, i) => (
        <div className="attachment" key={`${i}:${typeof image === 'string' ? image : image.name}`}>
          <DraftPhoto image={image} index={i} />
          {remove && (
            <button type="button" aria-label={`移除第 ${i + 1} 张图片`} disabled={disabled} onClick={() => remove(i)}>
              <X />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
