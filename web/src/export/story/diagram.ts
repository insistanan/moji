import type { Art } from '@shared/export/page.ts';
import { isSupportedMermaid, mermaidTooLarge, normalizeMermaid } from '@shared/visual/mermaid.ts';

// 将受控 Mermaid 源码编译为净化后的 SVG 数据地址；导出页面只以图片加载，不执行图表脚本或外部资源。
export async function renderDiagramImage(code: string, art: Art) {
  if (!isSupportedMermaid(code)) throw new Error('不支持的图表类型');
  if (mermaidTooLarge(code)) throw new Error('图表过大');
  const [{ renderMermaidSVG }, { default: purifier }] = await Promise.all([
    import('beautiful-mermaid'),
    import('dompurify'),
  ]);
  const svg = renderMermaidSVG(normalizeMermaid(code), {
    bg: art.palette.paper,
    fg: art.palette.ink,
    line: art.palette.muted,
    accent: art.palette.accent,
    muted: art.palette.muted,
    surface: art.palette.surface,
    border: art.palette.muted,
    font: 'system-ui',
    transparent: true,
  });
  const withoutFontImports = svg.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, (block) =>
    block.replace(/@import[^\n]*/gi, '')
  );
  const clean = purifier.sanitize(withoutFontImports, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { svg: true },
    FORBID_TAGS: ['foreignObject', 'image', 'use', 'a', 'script', 'animate', 'set'],
    FORBID_ATTR: ['href', 'xlink:href'],
  });
  const image = clean?.firstElementChild;
  if (!(image instanceof SVGSVGElement)) throw new Error('无法生成图表');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(image));
}
