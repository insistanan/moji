import type { Element, ElementContent, Root, Text } from 'hast';

const han = /\p{Script=Han}/u;
const punctuation = /[\p{P}\p{S}]/u;
const word = /[\p{L}\p{N}]/u;

function repair(node: Text, source: string): ElementContent[] | undefined {
  const text = node.value;
  if (!text.includes('**') || !han.test(text)) return;

  // 转义和字符实体在解析后也可能变成星号，只认原文中的字面标记。
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const raw = source.slice(start, end);
  if (raw !== text && /\\\*|&#(?:0*42|x0*2a);|&(?:ast|midast);/i.test(raw)) return;

  const parts: ElementContent[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/(?<![\\*])\*\*([^*\r\n]+)\*\*(?!\*)/gu)) {
    const from = match.index;
    const to = from + match[0].length;
    const label = match[1].trim();
    if (!label || !word.test(label)) continue;
    const before = text.charAt(from - 1);
    const after = text.charAt(to);
    if (!han.test(label) && !han.test(before) && !han.test(after)) continue;

    // 只补中文紧邻标点的分隔符和标记内侧留白，不跨行或跨行内元素配对。
    const blockedOpen = word.test(before) && punctuation.test(label[0]);
    const blockedClose = punctuation.test(label.at(-1)!) && word.test(after);
    if (!blockedOpen && !blockedClose && label === match[1]) continue;

    if (cursor < from) parts.push({ type: 'text', value: text.slice(cursor, from) });
    parts.push({ type: 'element', tagName: 'strong', properties: {}, children: [{ type: 'text', value: label }] });
    cursor = to;
  }
  if (!cursor) return;
  if (cursor < text.length) parts.push({ type: 'text', value: text.slice(cursor) });
  return parts;
}

export function chineseStrong() {
  return (root: Root, file: { toString(): string }) => {
    const source = file.toString();
    if (!source.includes('**')) return;
    function visit(parent: Element) {
      if (['pre', 'code', 'strong', 'a', 'kbd', 'samp'].includes(parent.tagName)) return;
      const children = parent.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child.type === 'element') visit(child);
        if (child.type === 'text') {
          const replacement = repair(child, source);
          if (replacement) children.splice(i, 1, ...replacement);
        }
      }
    }
    for (const child of root.children) if (child.type === 'element') visit(child);
  };
}
