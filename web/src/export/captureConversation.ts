import { imageId } from '../../../shared/contracts.ts';
import { webUrl } from '../../../shared/urls.ts';
import type { SearchGroup } from '../reading/searchGroups.ts';

export type Excerpt = {
  role: '提问' | '回答' | '图片' | '来源';
  turn: number;
  label: string;
  body: HTMLElement;
};
export type Snapshot = { messages: Excerpt[]; selection: Excerpt[] };
const allowed = new Set(
  'p div span h1 h2 h3 h4 h5 h6 br hr a strong em b i del s code pre kbd blockquote ul ol li dl dt dd table thead tbody tfoot tr td th section figure figcaption small details summary sup sub label'.split(
    ' '
  )
);
const omit = '.clip-actions,.copy-answer,.more-photos,.typesetting,svg,dialog,progress,.checklist small,[role=alert]';
export const localImage = (src: string) =>
  src.startsWith('/api/images/') && imageId.test(src.slice('/api/images/'.length));

function link(doc: Document, href: string) {
  const anchor = doc.createElement('a');
  anchor.href = href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

// 从已渲染的安全节点重新构造文档，不复制应用状态、事件、原始 HTML 或未选中的文本。
function copyContents(from: Node, into: HTMLElement, range?: Range) {
  const doc = into.ownerDocument;
  for (const child of from.childNodes) {
    if (range && !range.intersectsNode(child)) continue;
    if (child.nodeType === Node.TEXT_NODE) {
      const start = child === range?.startContainer ? range.startOffset : 0;
      const end = child === range?.endContainer ? range.endOffset : undefined;
      const text = (child.nodeValue ?? '').slice(start, end);
      if (text) into.append(text);
      continue;
    }
    if (!(child instanceof HTMLElement) || child.matches(omit)) continue;
    if (range && child.matches('.photo-grid[data-collapsed=true] > .clip:nth-child(n+5)')) continue;
    if (child instanceof HTMLImageElement || child.matches('.photo-failed[data-original]')) {
      const src = child.getAttribute('src') || child.dataset.original || '';
      if (!localImage(src) && !webUrl(src)) continue;
      const image = doc.createElement('img');
      image.src = src;
      image.alt = child.getAttribute('alt') || child.dataset.alt || '图片';
      image.referrerPolicy = 'no-referrer';
      const target = webUrl(child.dataset.source || '') || webUrl(child.dataset.original || '') || webUrl(src);
      if (target) {
        const anchor = link(doc, target.href);
        anchor.append(image);
        into.append(anchor);
      } else into.append(image);
      continue;
    }
    if (child instanceof HTMLInputElement && child.type === 'checkbox') {
      const box = doc.createElement('input');
      box.type = 'checkbox';
      box.defaultChecked = child.checked;
      into.append(box);
      continue;
    }
    if (child instanceof HTMLButtonElement) {
      if (child.matches('.artwork')) copyContents(child, into, range);
      if (child.matches('.palette button')) {
        const value = child.parentElement?.dataset.value;
        if (value && !range) into.append(value);
        else copyContents(child, into, range);
      }
      continue;
    }
    if (!allowed.has(child.localName)) continue;
    const href = child.localName === 'a' ? webUrl(child.getAttribute('href') ?? '') : undefined;
    const el = href ? link(doc, href.href) : doc.createElement(child.localName === 'a' ? 'span' : child.localName);
    if (child.className) el.className = child.className;
    if (child.matches('.color')) el.style.backgroundColor = child.style.backgroundColor;
    if (child.matches('.bar i')) el.style.width = child.style.width;
    if (child.matches('.prose-photos,.photo-grid')) el.dataset.count = child.dataset.count;
    if (child.matches('td,th')) el.style.textAlign = child.style.textAlign;
    copyContents(child, el, range);
    if (child instanceof HTMLOListElement) {
      const first = range ? Array.from(child.children).findIndex((row) => range.intersectsNode(row)) : 0;
      el.setAttribute('start', String(child.start + Math.max(first, 0)));
    }
    if (range && child.matches('.illustrated') && (!el.querySelector('.prose-photos') || el.childElementCount !== 3)) {
      el.classList.remove('illustrated');
    }
    if (range && child.matches('.prose-photos')) {
      el.dataset.count = String(el.childElementCount);
      el.classList.toggle('grouped', el.childElementCount > 1);
    }
    if (!range || el.childNodes.length || child.matches('hr,br,.color,.bar i')) into.append(el);
  }
}

export const exportSelector =
  'main > .question-wrap > .question, main > article[data-committed=true], main > .clip-image, main > .photo-grid, main > .clip-sources';

export function captureConversation(
  main: HTMLElement,
  groups: Map<number, SearchGroup>,
  picked?: Set<HTMLElement>
): Snapshot {
  const doc = document.implementation.createHTMLDocument();
  const selection: Excerpt[] = [];
  const messages: Excerpt[] = [];
  const selected = window.getSelection();
  const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : undefined;
  let turn = 0;
  for (const node of main.querySelectorAll<HTMLElement>(exportSelector)) {
    if (picked && !picked.has(node)) continue;
    const role = node.matches('.question')
      ? '提问'
      : node.matches('.clip-sources')
        ? '来源'
        : node.matches('article')
          ? '回答'
          : '图片';
    if (role === '提问') turn++;
    function add(target: Excerpt[], part?: Range) {
      const body = doc.createElement('section');
      body.className = role === '提问' ? 'question' : 'answer';
      if (role === '来源') {
        const first = node.querySelector<HTMLElement>('[data-source-group]')?.dataset.sourceGroup;
        const items = groups.get(Number(first))?.items;
        if (!items?.length) return;
        const list = doc.createElement('ol');
        for (const item of items) {
          const url = webUrl(item.url);
          if (!url) continue;
          const row = doc.createElement('li');
          const ref = link(doc, url.href);
          ref.textContent = item.title;
          row.append(ref);
          list.append(row);
        }
        body.append(list);
      } else if (node.matches('.photo-grid')) {
        const grid = doc.createElement('div');
        grid.className = 'photo-grid';
        copyContents(node, grid, part);
        body.append(grid);
      } else copyContents(node, body, part);
      const text = body.textContent?.trim().replace(/\s+/g, ' ') ?? '';
      const photos = body.querySelectorAll('img').length;
      if (!text && !photos && !body.querySelector('input')) return;
      const label = role === '来源' ? `${body.querySelectorAll('a').length} 个网页来源` : text || `${photos} 张图片`;
      target.push({ role, turn, label: label.slice(0, 130), body });
    }
    add(messages);
    if (!picked && range?.intersectsNode(node) && role !== '来源') add(selection, range);
  }
  return { messages, selection };
}
