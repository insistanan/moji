import type { Element, Root, RootContent } from 'hast';

// 只估算可见文字，不把 Markdown 标记和链接地址计入行宽。
export function textWidth(node: Element): number {
  let width = 0;
  for (const child of node.children) {
    if (child.type === 'element') width += textWidth(child);
    if (child.type === 'text') {
      for (const char of child.value) width += char.charCodeAt(0) < 128 ? 0.5 : 1;
    }
  }
  return width;
}

function isPhoto(node: RootContent) {
  if (node.type !== 'element') return false;
  if (node.tagName === 'img') return true;
  const only = node.children[0];
  return node.tagName === 'a' && node.children.length === 1 && only?.type === 'element' && only.tagName === 'img';
}

function spacing(node: RootContent) {
  return (node.type === 'text' && !node.value.trim()) || (node.type === 'element' && node.tagName === 'br');
}

function heading(node: RootContent) {
  if (node.type !== 'element') return false;
  if (/^h[1-6]$/.test(node.tagName)) return true;
  const first = node.children[0];
  return node.tagName === 'p' && node.children.length === 1 && first?.type === 'element' && first.tagName === 'strong';
}

function prose(node?: RootContent): node is Element {
  return node?.type === 'element' && node.tagName === 'p' && !heading(node) && !node.children.some(isPhoto);
}

function detailList(node?: RootContent): node is Element {
  if (node?.type !== 'element' || !['ul', 'ol'].includes(node.tagName)) return false;
  if (node.properties.className?.toString().includes('contains-task-list')) return false;
  const rows = node.children.filter((child) => child.type === 'element');
  return (
    rows.length <= 6 &&
    rows.every(
      (row) =>
        row.tagName === 'li' &&
        textWidth(row) <= 66 &&
        !row.children.some(
          (child) =>
            isPhoto(child) ||
            (child.type === 'element' && (['ul', 'ol', 'pre'].includes(child.tagName) || child.children.some(isPhoto)))
        )
    )
  );
}

function visibleText(node: Element): string {
  return node.children
    .map((child) => (child.type === 'text' ? child.value : child.type === 'element' ? visibleText(child) : ''))
    .join('');
}

function credit(node?: RootContent): node is Element {
  return (
    prose(node) &&
    textWidth(node) <= 80 &&
    /^(?:📷\s*)?(?:图片来源|图片出处|图源|摄影|Photo(?: credit| by)?|Image credit)\s*[:：·\s]/i.test(
      visibleText(node).trim()
    )
  );
}

// 保留原始图片节点与源码位置，只合并紧邻的简介、短列表和图片署名。
export function pictureLayout({ live }: { live: boolean }) {
  return (root: Root) => {
    const blocks: RootContent[] = [];
    let strip: Element | undefined;
    for (const node of root.children) {
      if (node.type === 'text' && !node.value.trim()) continue;
      if (node.type !== 'element' || node.tagName !== 'p' || !node.children.some(isPhoto)) {
        blocks.push(node);
        strip = undefined;
        continue;
      }
      const parts = node.children;
      let end = 0;
      while (end < parts.length && (isPhoto(parts[end]) || spacing(parts[end]))) end++;
      const pictures = parts.slice(0, end).filter(isPhoto);
      if (pictures.length) {
        if (!strip) {
          strip = { type: 'element', tagName: 'figure', properties: { className: ['prose-photos'] }, children: [] };
          blocks.push(strip);
        }
        strip.children.push(...pictures);
      }
      if (end < parts.length) {
        blocks.push(pictures.length ? { ...node, children: parts.slice(end) } : node);
        strip = undefined;
      }
    }
    if (!blocks.some((node) => node.type === 'element' && node.tagName === 'figure')) return;

    const result: RootContent[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const title = blocks[i];
      const next = blocks[i + 1];
      const after = blocks[i + 2];
      if (title.type === 'element' && heading(title)) {
        const [image, description] = prose(next) ? [after, next] : [next, after];
        // 介绍还在生成时就给右侧图片留出位置，避免先出现大图再突然缩小。
        const waiting = live && !description;
        if (
          image?.type === 'element' &&
          image.tagName === 'figure' &&
          image.children.length === 1 &&
          (waiting || prose(description) || detailList(description))
        ) {
          const media: Element = {
            type: 'element',
            tagName: 'div',
            properties: { className: ['illustration-media'] },
            children: [image],
          };
          const copy: Element = {
            type: 'element',
            tagName: 'div',
            properties: { className: ['illustration-copy'] },
            children: [],
          };
          const className = ['illustrated'];
          let end = i + 2;
          if (prose(description)) {
            copy.children.push(description);
            end++;
          }
          const list = blocks[end];
          const width = textWidth(copy);
          if (detailList(list)) {
            const rows = list.children.filter((child) => child.type === 'element');
            if (
              list.tagName === 'ul' &&
              rows.every((row) => /^\p{Extended_Pictographic}/u.test(visibleText(row).trim()))
            ) {
              list.properties.className = ['icon-points'];
            }
            copy.children.push(list);
            className.push(rows.length <= 2 && width <= 40 ? 'medium' : 'detailed');
            end++;
          } else if (width > 120 || textWidth(title) > 32) className.push('long');
          else if (width > 50) className.push('medium');
          const source = blocks[end];
          if (credit(source)) {
            media.children.push(source);
            end++;
          }
          result.push({
            type: 'element',
            tagName: 'section',
            properties: { className },
            children: [title, media, copy],
          });
          i = end - 1;
          continue;
        }
      }
      result.push(title);
    }
    root.children = result;
  };
}
