import { pageSpecSchema, type PageSpec } from '@shared/export/page.ts';
import { validatePageSpec, verifyQuotes, walkNodes } from '@shared/export/validate.ts';
import { modeOf } from '@shared/export/protocol.ts';
import { resourcesOfBrief } from '@shared/export/resources.ts';
import type { VisualResource } from '@shared/visual/resource.ts';
import storyCss from './story.css?inline';
import { renderStory, type RenderOptions } from './render.ts';
import { renderDiagramImage } from './diagram.ts';
import runtimeText from './runtime.js?raw';
import { paletteWarnings } from './tokens.ts';

// HTML 解析器会将 CRLF 规范化为 LF，摘要与内联文本必须一致。
const runtimeSource = runtimeText.replace(/\r\n?/g, '\n');

// 可信 HTML 序列化：先由 renderStory 生成语义节点，再内联样式与固定运行时（CSP 哈希放行）。
// 数据与脚本分离；JSON 转义防闭合标签逃逸；不保留编辑协议、原始范围、草稿编号或历史版本。

export type AssetPayload = { assetId: string; dataUrl: string; bytes: number; mime: string };

export type CompileInput = {
  spec: PageSpec;
  assets: AssetPayload[];
  sources: { ref: string; title: string; url: string }[];
  /** 已确认材料编号 → 从同一原文提取的受控可视化资源。 */
  resources?: Map<string, VisualResource>;
  /** 本地覆盖：标题、落款、动效（不改写服务器规格）。 */
  title?: string;
  signature?: string;
  motion?: 'full' | 'subtle';
  lang?: string;
};

export type CompileResult = { html: string; bytes: number; imageCount: number; warnings: string[] };

function escapeJsonForScript(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function sha256Base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const binary = Array.from(new Uint8Array(digest), (b) => String.fromCharCode(b)).join('');
  return btoa(binary);
}

export function applyOverrides(spec: PageSpec, input: Pick<CompileInput, 'title' | 'signature' | 'motion'>): PageSpec {
  const next = structuredClone(spec);
  if (input.title !== undefined && input.title.trim()) next.title = input.title.trim().slice(0, 60);
  if (input.signature !== undefined) {
    next.ending = { ...(next.ending ?? {}), signature: input.signature || undefined };
    if (!input.signature) {
      const ending = { ...next.ending };
      delete ending.signature;
      next.ending = Object.keys(ending).length ? ending : undefined;
    }
  }
  if (input.motion) next.motion = input.motion;
  return next;
}

export function checkBeforeExport(spec: PageSpec, brief: import('@shared/export/protocol.ts').ApprovedBrief) {
  const materials = brief.points.flatMap((point) => point.materials);
  const texts = new Map<string, string>();
  const imageRefs = new Map<string, string>();
  for (const material of materials) {
    if (material.kind === 'text' && material.text) texts.set(material.ref, material.text);
    if (material.kind === 'image' && material.imageId) imageRefs.set(material.ref, material.imageId);
  }
  const resources = resourcesOfBrief(brief);
  const { issues } = validatePageSpec(spec, {
    allowedRefs: new Set(materials.map((item) => item.ref)),
    allowedLinks: new Set(brief.publicSources.map((item) => item.ref)),
    imageRefs,
    resources,
    mode: modeOf(brief),
  });
  if (!issues.length) issues.push(...verifyQuotes(spec, texts));
  if (issues.length) throw new Error(issues[0].message);
}

export async function compileStory(input: CompileInput): Promise<CompileResult> {
  const spec = applyOverrides(input.spec, input);
  const parsed = pageSpecSchema.parse(spec);
  const byAsset = new Map(input.assets.map((asset) => [asset.assetId, asset]));
  for (const asset of parsed.assets) {
    if (!byAsset.get(asset.id)?.dataUrl) throw new Error('图片缺失，请替换或移除该图。');
  }
  const warnings = paletteWarnings(parsed.art);
  const diagrams = new Map<string, string>();
  for (const item of parsed.content) {
    if (item.kind !== 'mermaid') continue;
    try {
      diagrams.set(item.id, await renderDiagramImage(item.code, parsed.art));
    } catch (error) {
      console.error('图表生成失败', item.id, error);
      throw new Error(`图表「${item.alt}」无法生成，请修改图表内容后重试。`);
    }
  }
  const resources = input.resources ?? new Map<string, VisualResource>();
  const diagramSources = new Map<string, string>();
  for (const scene of parsed.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type !== 'visual') return;
      const resource = resources.get(node.ref);
      if (!resource || !resource.views.includes(node.view ?? resource.defaultView)) {
        throw new Error(`场景「${scene.name}」缺少可用的图表材料 ${node.ref}，请重新选材。`);
      }
      if (resource.kind === 'mermaid') diagramSources.set(node.ref, resource.code);
      if (resource.kind === 'table' && (node.view ?? resource.defaultView) === 'diagram' && resource.chart?.source) {
        diagramSources.set(node.ref, resource.chart.source);
      }
    });
  }
  for (const [ref, code] of diagramSources) {
    try {
      diagrams.set(`visual:${ref}`, await renderDiagramImage(code, parsed.art));
    } catch (error) {
      console.error('资源图表生成失败', ref, error);
      throw new Error('材料里的关系图无法生成，请修改材料或重新选择后再试。');
    }
  }
  const options: RenderOptions = {
    assetUrl: (assetId) => byAsset.get(assetId)?.dataUrl,
    sources: input.sources,
    diagrams,
    visuals: resources,
  };
  const root = renderStory(parsed, options);
  // 运行时只接收交互与动效模式，不携带正文、来源、材料编号或版本信息。
  const runtimeSpec = {
    version: 1,
    motion: parsed.motion ?? 'full',
    interactions: parsed.interactions ?? [],
  };
  const runtimeHash = await sha256Base64(runtimeSource);
  const csp = `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-${runtimeHash}'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
  const lang = parsed.lang ?? 'zh-CN';
  const html = `<!doctype html>\n<html lang="${lang}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="referrer" content="no-referrer">\n<meta http-equiv="Content-Security-Policy" content="${csp}">\n<title>${escapeHtml(parsed.title)}</title>\n<style>\n${storyCss}\n</style>\n</head>\n<body>\n${root.outerHTML}\n<script id="st-spec" type="application/json">${escapeJsonForScript(runtimeSpec)}</script>\n<script>${runtimeSource}</script>\n</body>\n</html>`;
  const bytes = new TextEncoder().encode(html).length;
  const imageCount = byAsset.size;
  return { html, bytes, imageCount, warnings };
}

export async function dataUrlFromBlob(blob: Blob) {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('图片读取失败。'));
    reader.readAsDataURL(blob);
  });
}

export function downloadStory(html: string, title: string) {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${(title.trim() || '网页').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 90)}.html`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
