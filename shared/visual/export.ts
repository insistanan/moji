import { layoutTree, layoutWorkflow, type VisualLayout } from './graph.ts';
import type { Presentation } from './content.ts';

function escapeXml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function layoutOf(block: Extract<Presentation, { type: 'tree' | 'workflow' }>): VisualLayout {
  return block.type === 'tree' ? layoutTree(block) : layoutWorkflow(block);
}

// 原生图的无损静态 SVG：完整节点与带方向标签的边，不含焦点、控件、脚本或内部身份信息。
export function graphSvg(block: Extract<Presentation, { type: 'tree' | 'workflow' }>) {
  const layout = layoutOf(block);
  const nodes = new Map(block.nodes.map((item) => [item.id, item]));
  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}" role="img">`
  );
  if (block.title) lines.push(`<title>${escapeXml(block.title)}</title>`);
  lines.push(
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="#596a62"/></marker></defs>'
  );
  lines.push(`<rect width="100%" height="100%" fill="#fffefa"/>`);
  for (const edge of layout.edges) {
    lines.push(
      `<path d="${edge.d}" fill="none" stroke="#718e81" stroke-width="1.4"${edge.back ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#arrow)"/>`
    );
    if (edge.label)
      lines.push(
        `<text x="${edge.lx.toFixed(1)}" y="${edge.ly.toFixed(1)}" text-anchor="middle" font-size="12" fill="#50645c" font-family="system-ui, sans-serif">${escapeXml(edge.label)}</text>`
      );
  }
  for (const item of layout.nodes) {
    const source = nodes.get(item.id);
    lines.push(
      `<g><rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="8" fill="#eef3ec" stroke="#92ab9c" stroke-width="1.2"/>`
    );
    if (source?.role)
      lines.push(
        `<text x="${(item.x + item.w / 2).toFixed(1)}" y="${(item.y + 16).toFixed(1)}" text-anchor="middle" font-size="10" fill="#596a62" font-family="system-ui, sans-serif">${escapeXml(source.role)}</text>`
      );
    item.lines.forEach((line, index) => {
      lines.push(
        `<text x="${(item.x + item.w / 2).toFixed(1)}" y="${(item.y + (source?.role ? 34 : 22) + index * 18).toFixed(1)}" text-anchor="middle" font-size="13" fill="#203e36" font-family="system-ui, sans-serif">${escapeXml(line)}</text>`
      );
    });
    lines.push('</g>');
  }
  lines.push('</svg>');
  return lines.join('\n');
}

export function tableJson(data: { headers: string[]; rows: string[][] }) {
  return JSON.stringify(
    {
      headers: data.headers,
      rows: data.rows,
    },
    null,
    2
  );
}
