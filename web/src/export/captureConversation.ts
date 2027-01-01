import { clipSources } from '../reading/Clip.tsx';
import { localImageId } from '@shared/media/images.ts';
import { webUrl } from '@shared/urls.ts';
import type { SearchGroup } from '../reading/searchGroups.ts';

export type Excerpt = {
  role: '提问' | '回答' | '图片' | '来源';
  turn: number;
  label: string;
  body: HTMLElement;
  materialText?: string;
  messageId?: string;
};
export type Snapshot = { messages: Excerpt[]; selection: Excerpt[] };
const allowed = new Set(
  'p div span h1 h2 h3 h4 h5 h6 br hr a strong em b i del s code pre kbd blockquote ul ol li dl dt dd table thead tbody tfoot tr td th section figure figcaption small details summary sup sub label nav'.split(
    ' '
  )
);
const omit =
  '.turn-extras,.relay-list,.plot-tools,.axis-choices,.data-plot output,.clip-actions,.copy-answer,.more-photos,.typesetting,svg,dialog,progress,.checklist small,[role=alert],.visual-tools,.visual-hint,.visual-detail,.visual-steps,.visual-status,.matrix-status,.view-notice';
export const localImage = (src: string) => localImageId(src) !== undefined;

function link(doc: Document, href: string) {
  const anchor = doc.createElement('a');
  anchor.href = href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function appendPlot(child: SVGSVGElement, into: HTMLElement, range?: Range) {
  const doc = into.ownerDocument;
  if (range && (child.contains(range.startContainer) || child.contains(range.endContainer))) return;
  const plot = child.cloneNode(true) as SVGSVGElement;
  plot.querySelector('.plot-cursor')?.remove();
  // 静态快照只保留完整图，不带临时焦点、选中、路径高亮或键盘身份。
  for (const marked of plot.querySelectorAll('[class]')) {
    marked.classList.remove('is-focus', 'is-neighbor', 'is-path', 'is-dim', 'is-active');
  }
  for (const node of plot.querySelectorAll('[tabindex],[role],[aria-pressed]')) {
    node.removeAttribute('tabindex');
    node.removeAttribute('role');
    node.removeAttribute('aria-pressed');
  }
  // 独立 SVG 不保留组件生成的 marker 身份。
  for (const marker of plot.querySelectorAll('marker[id]')) {
    const old = marker.getAttribute('id')!;
    const next = 'arrow';
    marker.setAttribute('id', next);
    for (const target of plot.querySelectorAll('[marker-end],[marker-start],[marker-mid]')) {
      for (const attr of ['marker-end', 'marker-start', 'marker-mid']) {
        if (target.getAttribute(attr) === `url(#${old})`) target.setAttribute(attr, `url(#${next})`);
      }
    }
  }
  const image = doc.createElement('img');
  image.alt = child.getAttribute('aria-label') ?? '数据图表';
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(plot));
  into.append(image);
}

function appendPhoto(child: HTMLElement, into: HTMLElement) {
  const doc = into.ownerDocument;
  const src = child.getAttribute('src') || child.dataset.original || '';
  if (!localImage(src) && !webUrl(src)) return;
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
}

function appendButtonLabel(child: HTMLButtonElement, into: HTMLElement, range?: Range) {
  if (child.matches('.artwork')) copyContents(child, into, range);
  if (child.matches('.palette button')) {
    const value = child.parentElement?.dataset.value;
    if (value && !range) into.append(value);
    else copyContents(child, into, range);
  }
  if (child.matches('.visual-outline button')) copyContents(child, into, range);
}

function copyElementShell(doc: Document, child: HTMLElement) {
  const href = child.localName === 'a' ? webUrl(child.getAttribute('href') ?? '') : undefined;
  const note =
    child.matches('a[data-footnote-ref],a[data-footnote-backref]') && child.getAttribute('href')?.startsWith('#moji-');
  const el = href
    ? link(doc, href.href)
    : doc.createElement(child.localName === 'a' && !note ? 'span' : child.localName);
  if (note) el.setAttribute('href', child.getAttribute('href')!);
  if (child.localName === 'details' && child.hasAttribute('open')) el.setAttribute('open', '');
  if (child.id.startsWith('moji-')) el.id = child.id;
  if (child.className) {
    el.className = child.className
      .split(/\s+/)
      .filter((name) => name && !['is-focus', 'is-dim', 'is-neighbor', 'is-path', 'is-active'].includes(name))
      .join(' ');
  }
  if (child.matches('.color')) el.style.backgroundColor = child.style.backgroundColor;
  if (child.matches('.bar i')) el.style.width = child.style.width;
  if (child.matches('.prose-photos,.photo-grid')) el.dataset.count = child.dataset.count;
  if (child.matches('td,th')) el.style.textAlign = child.style.textAlign || child.getAttribute('align') || '';
  return el;
}

function appendContainer(child: HTMLElement, into: HTMLElement, range: Range | undefined, material: boolean) {
  const doc = into.ownerDocument;
  if (!allowed.has(child.localName)) return;
  // 局部划选保留可见的折叠标题，但不夹带折叠区里未被选中的隐藏内容。
  if (range && child.localName === 'details' && !child.hasAttribute('open')) {
    const visible = doc.createElement('div');
    const summary = child.children[0];
    if (summary?.localName === 'summary') copyContents(summary, visible, range);
    if (visible.childNodes.length) into.append(visible);
    return;
  }
  const el = copyElementShell(doc, child);
  copyContents(child, el, range, material);
  if (child.matches('.plot-original[hidden]') && !range) {
    const details = doc.createElement('details');
    const summary = doc.createElement('summary');
    summary.textContent = '查看原始数据';
    details.append(summary, el);
    into.append(details);
    return;
  }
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

function appendMedia(child: HTMLElement, into: HTMLElement) {
  const doc = into.ownerDocument;
  if (child.matches('.formula[data-tex]')) {
    // KaTeX 以 trust:false 输出的 MathML 是一个整体，不复制页面上的任意 HTML。
    const math = child.querySelector('math');
    if (math) {
      const span = doc.createElement('span');
      span.className = 'formula';
      span.append(doc.importNode(math, true));
      into.append(span);
    }
    return true;
  }
  if (child.matches('.diagram-scroll > img') && child.getAttribute('src')?.startsWith('data:image/svg+xml;')) {
    const image = doc.createElement('img');
    image.src = child.getAttribute('src')!;
    image.alt = 'Mermaid 图表';
    into.append(image);
    return true;
  }
  if (child instanceof HTMLImageElement || child.matches('.photo-failed[data-original]')) {
    appendPhoto(child, into);
    return true;
  }
  if (child instanceof HTMLInputElement && child.type === 'checkbox') {
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.defaultChecked = child.checked;
    into.append(box);
    return true;
  }
  return false;
}

function appendHtml(child: HTMLElement, into: HTMLElement, range: Range | undefined, material: boolean) {
  const markdown = material && !range && clipSources.get(child);
  if (markdown) {
    into.append(`\n\n${markdown}\n\n`);
    return;
  }
  if (range && child.matches('.plot-original[hidden],.diagram details:not([open])')) return;
  if (range && child.matches('.photo-grid[data-collapsed=true] > .clip:nth-child(n+5)')) return;
  if (appendMedia(child, into)) return;
  if (child instanceof HTMLButtonElement) appendButtonLabel(child, into, range);
  else appendContainer(child, into, range, material);
}

// 从已渲染的安全节点重新构造文档，不复制应用状态、事件、原始 HTML 或未选中的文本。
function copyContents(from: Node, into: HTMLElement, range?: Range, material = false) {
  for (const child of from.childNodes) {
    if (range && !range.intersectsNode(child)) continue;
    if (child.nodeType === Node.TEXT_NODE) {
      const start = child === range?.startContainer ? range.startOffset : 0;
      const end = child === range?.endContainer ? range.endOffset : undefined;
      const text = (child.nodeValue ?? '').slice(start, end);
      if (text) into.append(text);
      continue;
    }
    if (child instanceof SVGSVGElement && child.matches('.plot-scroll > svg, .visual-scroll > svg')) {
      appendPlot(child, into, range);
    } else if (child instanceof HTMLElement && !child.matches(omit)) {
      appendHtml(child, into, range, material);
    }
  }
}

export function excerptText(body: HTMLElement) {
  const copy = body.cloneNode(true) as HTMLElement;
  copy.querySelector('[data-attachment-names]')?.remove();
  for (const node of copy.querySelectorAll('p,li,h1,h2,h3,h4,h5,h6,tr,pre,blockquote,br')) node.after('\n');
  for (const cell of copy.querySelectorAll('td,th')) cell.after('\t');
  return (copy.textContent ?? '').trim();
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
      if (!part && role === '提问') {
        const row = node.parentElement?.nextElementSibling;
        if (row?.matches('.document-row')) {
          const names = Array.from(row.querySelectorAll('.document-link > span'), (s) => s.textContent);
          const label = doc.createElement('small');
          label.dataset.attachmentNames = '';
          label.textContent = '附件：' + names.join('、');
          body.append(doc.createElement('br'), label);
        }
      }
      const text = body.textContent?.trim().replace(/\s+/g, ' ') ?? '';
      const photos = body.querySelectorAll('img').length;
      if (!text && !photos && !body.querySelector('input')) return;
      const label = role === '来源' ? `${body.querySelectorAll('a').length} 个网页来源` : text || `${photos} 张图片`;
      const entry: Excerpt = {
        role,
        turn,
        label: label.slice(0, 130),
        body,
        messageId: node.closest<HTMLElement>('[data-message]')?.dataset.message,
      };
      if (!part && role === '回答' && node.querySelector('.clip')) {
        const material = doc.createElement('section');
        copyContents(node, material, undefined, true);
        entry.materialText = excerptText(material);
      }
      target.push(entry);
    }
    add(messages);
    if (!picked && range?.intersectsNode(node) && role !== '来源') add(selection, range);
  }
  return { messages, selection };
}
