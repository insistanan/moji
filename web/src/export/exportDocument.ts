import layout from '../reading/pictureLayout.css?inline';
import paper from './exportDocument.css?inline';
import technical from '../reading/technical.css?inline';
import { localImage, type Excerpt } from './captureConversation.ts';

async function embed(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok || !/^image\/(png|jpeg|webp|gif)$/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error('无法读取本地图片，请检查图片是否仍可打开。');
  }
  const blob = await response.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('图片读取失败，请重新导出。'));
    reader.readAsDataURL(blob);
  });
}

export function titleMaterial(entries: Excerpt[]) {
  const text = entries
    .map(({ role, body }) => {
      const copy = body.cloneNode(true) as HTMLElement;
      for (const formula of copy.querySelectorAll('math')) formula.replaceWith(formula.querySelector('annotation')?.textContent ?? formula.textContent ?? '');
      for (const image of copy.querySelectorAll('img')) image.replaceWith(` ${image.alt} `);
      for (const block of copy.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,td,th,div,dt,dd,label')) block.append(' ');
      return `${role}：${copy.textContent?.trim().replace(/\s+/g, ' ')}`;
    })
    .join('\n');
  if (text.length <= 16000) return text;
  // 长文均匀采样，避免只给前几条消息拟标题。
  return Array.from({ length: 10 }, (_, i) => {
    const start = Math.floor((i * (text.length - 1500)) / 9);
    return text.slice(start, start + 1500);
  }).join('\n…\n');
}

export function setPageTitle(doc: Document, title: string, pending: boolean) {
  const heading = doc.querySelector('header h1');
  if (!heading) return;
  doc.title = title;
  heading.textContent = title;
  if (pending) heading.setAttribute('aria-busy', 'true');
  else heading.removeAttribute('aria-busy');
}

// A self-contained red seal; no remote links or scripts in the exported page.
const chickenSeal = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="#b63925" d="M3 1 62 3 61 62 1 61Z"/><g fill="none" stroke="#fff4dc" stroke-width="2"><path d="M7 6 57 7 56 57 6 56Z" stroke-dasharray="47 3 13 2"/><path d="M17 33Q32 48 48 33Q47 51 32 51T17 33Z"/></g><path fill="#fff4dc" d="M31 18Q12 14 10 34 24 35 32 24 39 35 54 32 48 14 34 18L39 10 32 13 26 10Z"/><circle fill="#fff4dc" cx="25" cy="35" r="2.5"/><circle fill="#fff4dc" cx="39" cy="35" r="2.5"/><path fill="#fff4dc" d="m27 41 5-4 5 4-5 4Z"/></svg>';

export function setSeal(doc: Document, enabled: boolean) {
  const main = doc.querySelector('main');
  if (!main) return;
  const existing = main.querySelector(':scope > .moji-seal');
  if (!enabled) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const stamp = doc.createElement('img');
  stamp.className = 'moji-seal';
  stamp.alt = '墨叽印';
  stamp.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(chickenSeal);
  main.append(stamp);
}

export async function composeDocument(entries: Excerpt[], title: string, showRemote: boolean, signal: AbortSignal) {
  const doc = document.implementation.createHTMLDocument(title);
  doc.documentElement.lang = 'zh-CN';
  const style = doc.createElement('style');
  style.textContent = `${layout}\n${paper}\n${technical}`;
  doc.head.append(style);
  const header = doc.createElement('header');
  const imprint = doc.createElement('div');
  const date = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  imprint.textContent = `墨叽   /   ${date}`;
  const heading = doc.createElement('h1');
  heading.textContent = title;
  header.append(imprint, heading);
  const main = doc.createElement('main');
  main.append(header);
  for (const item of entries) {
    const article = doc.createElement('article');
    const label = doc.createElement('small');
    label.className = 'byline';
    label.textContent = item.role;
    const body = doc.importNode(item.body, true);
    const first = body.firstElementChild;
    if (item === entries[0] && first?.matches('h1,h2,h3') && first.textContent === title) {
      first.remove();
      if (!body.childElementCount) continue;
    }
    article.append(label, body);
    main.append(article);
  }
  doc.body.append(main);
  setPageTitle(doc, title, !title);
  const cache = new Map<string, string>();
  for (const image of Array.from(doc.images)) {
    const src = image.getAttribute('src')!;
    if (src.startsWith('data:image/svg+xml;')) continue;
    if (localImage(src)) {
      if (!cache.has(src)) cache.set(src, await embed(src, signal));
      image.src = cache.get(src)!;
    } else if (!showRemote) {
      const anchor = image.closest('a')!;
      anchor.className = 'image-link';
      anchor.textContent = image.alt;
    }
  }
  return doc;
}

export function serializePage(doc: Document) {
  const meta = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`;
  return `<!doctype html>\n<html lang="zh-CN"><head>${meta}${doc.head.innerHTML}</head><body>${doc.body.innerHTML}</body></html>`;
}

export function downloadDocument(html: string, title: string) {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 90)}.html`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
