export const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const maxImageBytes = 10 * 1024 * 1024;
export const maxImages = 6;
export const imageId = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
export const imagePrefix = '/api/images/';
export const imageSrc = (id: string) => imagePrefix + id;

export type WebImage = { src: string; alt: string; source?: string; thumbnail?: string };

export function isImageType(value: string): value is (typeof imageTypes)[number] {
  return imageTypes.some((type) => type === value);
}

export function localImageId(src: string) {
  if (!src.startsWith(imagePrefix)) return;
  const id = src.slice(imagePrefix.length);
  return imageId.test(id) ? id : undefined;
}
