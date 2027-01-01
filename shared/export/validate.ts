import { walkNodes } from './nodes.ts';
import { numeric, axisValues, supportedData } from './numbers.ts';
import { interactionIssues } from './interactions.ts';
import { isSupportedMermaid, mermaidTooLarge, mermaidTypeList } from '../visual/mermaid.ts';
import { explainerIssues } from './explainer.ts';
import type { VisualResource } from '../visual/resource.ts';
import type { ExportMode } from './protocol.ts';
export { walkNodes } from './nodes.ts';
import {
  pageSpecSchema,
  storyId,
  type ContentItem,
  type Interaction,
  type PageSpec,
  type Scene,
  type StoryNode,
  storyLimits,
} from './page.ts';

// 三层校验的第一层：结构与资源引用（确定性阻断）。语义核对由用户完成，不把 schema 通过说成事实已核实。

export type ValidationIssue = {
  code: string;
  message: string;
  sceneId?: string;
  nodeId?: string;
  ref?: string;
  pointIds?: string[];
};

export type ValidationContext = {
  /** 本次允许使用的材料编号（来自用户确认的 ApprovedBrief）。 */
  allowedRefs: Set<string>;
  /** 来源链接编号 → 是否在允许的来源中。 */
  allowedLinks?: Set<string>;
  /** 用户已启用但可能未被覆盖的要点。 */
  requiredPoints?: { id: string; title: string }[];
  /** 允许的图片来源编号 → 图片标识（用于核对资源）。 */
  imageRefs?: Map<string, string>;
  /** 已确认材料编号 → 从同一原文提取的可视化资源。 */
  resources?: Map<string, VisualResource>;
  /** 讲解或自由设计方向；旧记录缺省按自由设计处理。 */
  mode?: ExportMode;
  /** 本地删除场景后允许覆盖表收缩（不再强制每个要点都出现）。 */
  relaxCoverage?: boolean;
};

function countNodes(scene: Scene) {
  let count = 0;
  let depth = 0;
  walkNodes(scene.layout, (entry) => {
    count++;
    depth = Math.max(depth, entry.depth);
  });
  return { count, depth };
}

function contentRefs(node: StoryNode): string[] {
  switch (node.type) {
    case 'text':
      return node.content ? [node.content] : [];
    case 'figure':
    case 'stat':
    case 'dataview':
    case 'formula':
    case 'code':
    case 'diagram':
      return [node.content];
    default:
      return [];
  }
}

function allText(node: StoryNode): string[] {
  switch (node.type) {
    case 'text':
      return node.text ? [node.text] : [];
    case 'badge':
      return [node.text];
    case 'list':
      return node.items.map((item) => item.text);
    case 'details':
      return [node.summary];
    case 'visual':
      return [node.title, node.caption].filter((value): value is string => !!value);
    default:
      return [];
  }
}

function normalizeQuoteText(value: string) {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function collectText(node: StoryNode, out: string[]) {
  out.push(...allText(node));
  switch (node.type) {
    case 'grid':
    case 'stack':
    case 'rail':
      for (const item of node.items) collectText(item, out);
      break;
    case 'split':
      collectText(node.first, out);
      collectText(node.second, out);
      break;
    case 'layers':
      for (const item of node.items) collectText(item.node, out);
      break;
    case 'sticky':
      collectText(node.visual, out);
      for (const step of node.steps) collectText(step, out);
      break;
    case 'details':
      collectText(node.content, out);
      break;
    default:
      break;
  }
}

export function validatePageSpec(
  input: unknown,
  ctx: ValidationContext
): { page?: PageSpec; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  const parsed = pageSpecSchema.safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 12)) {
      issues.push({ code: 'SCHEMA', message: `${issue.path.join('.') || '根'}: ${issue.message}` });
    }
    return { issues };
  }
  const page = parsed.data;

  const index = indexPage(page, issues);
  checkNodeBudget(page, issues);
  const allowedLinks = ctx.allowedLinks ?? new Set<string>();
  checkScenes(page, ctx, index, allowedLinks, issues);
  checkContent(page, ctx, index.assetIds, issues);
  checkAssets(page, ctx, issues);
  checkDataViews(page, index.contentIds, issues);
  issues.push(...interactionIssues(page, index.nodeById));
  checkCoverage(page, ctx, index, allowedLinks, issues);
  if (ctx.mode === 'explainer' && !issues.length) {
    issues.push(
      ...explainerIssues(page, {
        hasVisualMaterials: [...(ctx.resources?.values() ?? [])].some((resource) => resource.kind !== 'code'),
      })
    );
  }
  return { page: issues.length ? undefined : page, issues };
}

function indexPage(page: PageSpec, issues: ValidationIssue[]) {
  const sceneIds = new Set<string>();
  const contentIds = new Map<string, ContentItem>();
  const assetIds = new Map<string, PageSpec['assets'][number]>();
  const interactionIds = new Map<string, Interaction>();
  for (const scene of page.scenes) {
    if (sceneIds.has(scene.id))
      issues.push({ code: 'SCENE_DUPLICATE', message: `场景 ${scene.id} 重复`, sceneId: scene.id });
    sceneIds.add(scene.id);
  }
  for (const item of page.content) {
    if (contentIds.has(item.id)) issues.push({ code: 'CONTENT_DUPLICATE', message: `内容 ${item.id} 重复` });
    contentIds.set(item.id, item);
  }
  for (const asset of page.assets) {
    if (assetIds.has(asset.id)) issues.push({ code: 'ASSET_DUPLICATE', message: `资源 ${asset.id} 重复` });
    assetIds.set(asset.id, asset);
  }
  for (const interaction of page.interactions ?? []) {
    if (interactionIds.has(interaction.id))
      issues.push({ code: 'INTERACTION_DUPLICATE', message: `交互 ${interaction.id} 重复` });
    interactionIds.set(interaction.id, interaction);
  }

  return { sceneIds, contentIds, assetIds, interactionIds, nodeById: new Map<string, StoryNode>() };
}

type PageIndex = ReturnType<typeof indexPage>;

function checkNodeBudget(page: PageSpec, issues: ValidationIssue[]) {
  let totalNodes = 0;
  for (const scene of page.scenes) {
    const { count, depth } = countNodes(scene);
    totalNodes += count;
    if (count > storyLimits.sceneNodes) {
      issues.push({
        code: 'NODE_BUDGET',
        message: `场景「${scene.name}」节点过多（${count} > ${storyLimits.sceneNodes}）`,
        sceneId: scene.id,
      });
    }
    if (depth > storyLimits.depth) {
      issues.push({
        code: 'DEPTH_LIMIT',
        message: `场景「${scene.name}」嵌套超过 ${storyLimits.depth} 层`,
        sceneId: scene.id,
      });
    }
  }
  if (totalNodes > storyLimits.nodes)
    issues.push({ code: 'NODE_BUDGET', message: `总节点数超过预算（${totalNodes} > ${storyLimits.nodes}）` });
}

function checkScenes(
  page: PageSpec,
  ctx: ValidationContext,
  index: PageIndex,
  allowedLinkRefs: Set<string>,
  issues: ValidationIssue[]
) {
  const { nodeById, contentIds, interactionIds } = index;
  for (const scene of page.scenes) {
    const texts: string[] = [];
    walkNodes(scene.layout, ({ node }) => {
      checkNodeReferences(node, scene, nodeById, contentIds, issues);
      switch (node.type) {
        case 'text':
          checkText(node, scene, ctx, contentIds, issues);
          break;
        case 'sources': {
          checkSourceLinks(node.items ?? page.sources ?? [], scene, allowedLinkRefs, issues);
          break;
        }
        case 'figure':
        case 'dataview':
        case 'stat':
        case 'formula':
        case 'code':
        case 'diagram': {
          const item = contentIds.get(node.content);
          const [kind, label] = nodeKinds[node.type];
          if (item && item.kind !== kind)
            issues.push({
              code: 'CONTENT_KIND',
              message: `${label}只能引用 ${kind} 内容 ${node.content}`,
              sceneId: scene.id,
            });
          break;
        }
        case 'list':
          checkList(node, scene, ctx, contentIds, issues);
          break;
        case 'control': {
          checkControl(node, scene, interactionIds, issues);
          break;
        }
        case 'visual':
          checkVisual(node, scene, ctx, issues);
          break;
        default:
          checkLayout(node, scene, issues);
      }
    });
    collectText(scene.layout, texts);
    const sceneChars = texts.join('').length;
    if (sceneChars > storyLimits.sceneText) {
      issues.push({
        code: 'TEXT_BUDGET',
        message: `场景「${scene.name}」文字过多（${sceneChars} > ${storyLimits.sceneText}）`,
        sceneId: scene.id,
      });
    }
  }
}

function checkNodeReferences(
  node: StoryNode,
  scene: Scene,
  nodeById: PageIndex['nodeById'],
  contentIds: PageIndex['contentIds'],
  issues: ValidationIssue[]
) {
  if (node.id) {
    if (!storyId.safeParse(node.id).success) {
      issues.push({ code: 'NODE_ID', message: `节点 id「${node.id}」格式无效`, sceneId: scene.id });
    } else if (nodeById.has(node.id)) {
      issues.push({ code: 'NODE_ID_DUPLICATE', message: `节点 id「${node.id}」重复`, sceneId: scene.id });
    }
    nodeById.set(node.id, node);
  }
  for (const ref of contentRefs(node)) {
    if (!contentIds.has(ref)) {
      issues.push({
        code: 'CONTENT_MISSING',
        message: `场景「${scene.name}」引用了不存在的内容 ${ref}`,
        sceneId: scene.id,
      });
    }
  }
}

function checkSourceLinks(
  refs: readonly string[],
  scene: Scene,
  allowedLinkRefs: Set<string>,
  issues: ValidationIssue[]
) {
  if (!refs.length) issues.push({ code: 'SOURCE_MISSING', message: '来源节点缺少已确认的链接。', sceneId: scene.id });
  for (const ref of refs) {
    if (!allowedLinkRefs.has(ref)) {
      issues.push({
        code: 'SOURCE_NOT_ALLOWED',
        message: `来源节点引用了未获准的链接 ${ref}`,
        sceneId: scene.id,
      });
    }
  }
}

function checkList(
  node: Extract<StoryNode, { type: 'list' }>,
  scene: Scene,
  ctx: ValidationContext,
  contentIds: PageIndex['contentIds'],
  issues: ValidationIssue[]
) {
  for (const entry of node.items) {
    if (entry.content && contentIds.get(entry.content)?.kind !== 'text') {
      issues.push({
        code: 'CONTENT_MISSING',
        message: `列表引用了不存在的内容 ${entry.content}`,
        sceneId: scene.id,
      });
    }
    if (entry.ref && !ctx.allowedRefs.has(entry.ref)) {
      issues.push({
        code: 'REF_NOT_ALLOWED',
        message: `列表引用了未获准的材料 ${entry.ref}`,
        sceneId: scene.id,
      });
    }
  }
}

function checkControl(
  node: Extract<StoryNode, { type: 'control' }>,
  scene: Scene,
  interactionIds: PageIndex['interactionIds'],
  issues: ValidationIssue[]
) {
  const interaction = interactionIds.get(node.interaction);
  if (!interaction) {
    issues.push({
      code: 'INTERACTION_MISSING',
      message: `控件引用了不存在的交互 ${node.interaction}`,
      sceneId: scene.id,
    });
  } else if (interaction.kind === 'scroll' || interaction.kind === 'hover') {
    issues.push({
      code: 'INTERACTION_CONTROL',
      message: `交互 ${node.interaction} 由${interaction.kind === 'scroll' ? '滚动' : '悬停'}触发，不需要 control 控件`,
      sceneId: scene.id,
    });
  }
}

const nodeKinds = {
  figure: ['image', '图片节点'],
  dataview: ['table', '数据视图'],
  stat: ['stat', '数字节点'],
  formula: ['formula', '公式节点'],
  code: ['code', '代码节点'],
  diagram: ['mermaid', '图表节点'],
} as const;

function checkText(
  node: Extract<StoryNode, { type: 'text' }>,
  scene: Scene,
  ctx: ValidationContext,
  contentIds: PageIndex['contentIds'],
  issues: ValidationIssue[]
) {
  if (node.ref && !ctx.allowedRefs.has(node.ref)) {
    issues.push({ code: 'REF_NOT_ALLOWED', message: '文字引用了未获准的材料。', sceneId: scene.id });
  }
  if (
    (node.role === 'quote' || node.variant === 'quote') &&
    (!node.content || (contentIds.get(node.content) as { role?: string } | undefined)?.role !== 'quote')
  ) {
    issues.push({ code: 'QUOTE_NO_REF', message: '引文必须关联已核对的原话。', sceneId: scene.id });
  }
  if (node.content) {
    const item = contentIds.get(node.content);
    if (item && item.kind !== 'text') {
      issues.push({
        code: 'CONTENT_KIND',
        message: `文字节点不能引用 ${item.kind} 类型的内容 ${node.content}`,
        sceneId: scene.id,
      });
    }
  }
  if ([node.content, node.text, node.title].filter(Boolean).length > 1) {
    issues.push({
      code: 'TEXT_AMBIGUOUS',
      message: `文字节点 ${node.id ?? node.content} 只能指定一种文字来源`,
      sceneId: scene.id,
    });
  }
  if (!node.content && !node.text && !node.title) {
    issues.push({ code: 'TEXT_EMPTY', message: `场景「${scene.name}」有空的文字节点`, sceneId: scene.id });
  }
}

function checkLayout(node: StoryNode, scene: Scene, issues: ValidationIssue[]) {
  if (node.type === 'shape' && node.shape === 'path' && !node.points) {
    issues.push({ code: 'SHAPE_INVALID', message: '路径图元需要 points', sceneId: scene.id });
  }
  if (node.type === 'layers') {
    for (const item of node.items) {
      if ((item.x ?? 0) < -20 || (item.x ?? 0) > 80 || (item.y ?? 0) < -20 || (item.y ?? 0) > 80) {
        issues.push({ code: 'LAYER_BOUNDS', message: '层叠位置超出允许范围', sceneId: scene.id });
      }
    }
  }
  if (node.type === 'grid' && node.columns !== undefined && node.columns > 12) {
    issues.push({ code: 'GRID_COLUMNS', message: '网格列数不能超过 12', sceneId: scene.id });
  }
}

function checkVisual(
  node: Extract<StoryNode, { type: 'visual' }>,
  scene: Scene,
  ctx: ValidationContext,
  issues: ValidationIssue[]
) {
  const where = { sceneId: scene.id, ...(node.id ? { nodeId: node.id } : {}), ref: node.ref };
  if (!node.id) {
    issues.push({ code: 'VISUAL_ID', message: `资源展示 ${node.ref} 需要 id，才能在预览中切换视图`, ...where });
  }
  if (!ctx.allowedRefs.has(node.ref)) {
    issues.push({ code: 'REF_NOT_ALLOWED', message: `资源展示引用了未获准的材料 ${node.ref}`, ...where });
    return;
  }
  const resource = ctx.resources?.get(node.ref);
  if (!resource || resource.kind === 'code') {
    issues.push({
      code: 'VISUAL_SOURCE',
      message: `资源展示引用的材料 ${node.ref} 不是完整可用的表格或视图`,
      ...where,
    });
    return;
  }
  const view = node.view ?? resource.defaultView;
  if (resource.kind === 'mermaid' && mermaidTooLarge(resource.code)) {
    issues.push({
      code: 'DIAGRAM_SIZE',
      message: `材料 ${node.ref} 的关系图过大，请精简节点或拆分成多张图。`,
      ...where,
    });
  }
  if (!resource.views.includes(view)) {
    issues.push({
      code: 'VISUAL_VIEW',
      message: `材料 ${node.ref} 不支持视图「${view}」，可用：${resource.views.join('、') || '无'}`,
      ...where,
    });
  }
  if (node.column) {
    if (resource.kind !== 'table') {
      issues.push({ code: 'VISUAL_COLUMN', message: `材料 ${node.ref} 不是数据表，不能按列聚焦`, ...where });
    } else if (view !== 'matrix') {
      issues.push({ code: 'VISUAL_COLUMN', message: `材料 ${node.ref} 只能在比较矩阵中突出列`, ...where });
    } else if (!resource.data.headers.slice(1).includes(node.column)) {
      issues.push({
        code: 'VISUAL_COLUMN',
        message: `材料 ${node.ref} 找不到可聚焦的列「${node.column}」`,
        ...where,
      });
    }
  }
}

function checkContent(
  page: PageSpec,
  ctx: ValidationContext,
  assetIds: PageIndex['assetIds'],
  issues: ValidationIssue[]
) {
  // 内容条目：引用、数据、资源与引语一致性
  let totalChars = 0;
  let usedImages = 0;

  for (const item of page.content) {
    if (item.ref && !ctx.allowedRefs.has(item.ref)) {
      issues.push({ code: 'REF_NOT_ALLOWED', message: `内容 ${item.id} 引用了未获准的材料 ${item.ref}` });
    }
    if (item.kind === 'text') {
      totalChars += item.text.length;
      if (item.role === 'claim' || item.role === 'inference') {
        if (!item.ref && !item.source) {
          issues.push({ code: 'CLAIM_ORIGIN', message: `判断/推测 ${item.id} 需要标明依据或注明为推测` });
        }
      }
    }
    if (item.kind === 'table') {
      totalChars += item.rows.flat().join('').length + item.headers.join('').length;
      checkTable(item, issues);
    }
    if (item.kind === 'formula') totalChars += item.tex.length;
    if (item.kind === 'code') totalChars += item.code.length;
    if (item.kind === 'mermaid') {
      totalChars += item.code.length + item.alt.length + (item.caption?.length ?? 0);
      if (!isSupportedMermaid(item.code)) {
        issues.push({
          code: 'DIAGRAM_TYPE',
          message: `图表 ${item.id} 使用了不支持的图表类型，支持：${mermaidTypeList}。`,
        });
      } else if (mermaidTooLarge(item.code)) {
        issues.push({ code: 'DIAGRAM_SIZE', message: `图表 ${item.id} 过大，请精简节点或拆分成多张图。` });
      }
    }
    if (item.kind === 'stat') totalChars += item.value.length + item.label.length;
    if (item.kind === 'image') {
      totalChars += item.alt.length;
      const asset = assetIds.get(item.asset);
      if (!asset) {
        issues.push({ code: 'ASSET_MISSING', message: `图片内容 ${item.id} 引用了不存在的资源 ${item.asset}` });
      } else {
        usedImages++;
        checkImageReference(item, asset, ctx, issues);
      }
    }
  }
  if (totalChars > storyLimits.text)
    issues.push({ code: 'TEXT_BUDGET', message: `页面文字总量超过预算（${totalChars}）` });
  if (usedImages > storyLimits.assets)
    issues.push({ code: 'ASSET_BUDGET', message: `图片数量超过预算（${usedImages} > ${storyLimits.assets}）` });
}

function checkImageReference(
  item: Extract<ContentItem, { kind: 'image' }>,
  asset: PageSpec['assets'][number],
  ctx: ValidationContext,
  issues: ValidationIssue[]
) {
  if (!ctx.allowedRefs.has(asset.source)) {
    issues.push({ code: 'ASSET_NOT_ALLOWED', message: `资源 ${asset.id} 使用了未获准的材料 ${asset.source}` });
  }
  if (item.ref && item.ref !== asset.source) {
    issues.push({ code: 'IMAGE_REF_MISMATCH', message: `图片内容 ${item.id} 的 ref 与资源来源不一致` });
  }
  if (ctx.imageRefs && !ctx.imageRefs.has(asset.source)) {
    issues.push({ code: 'ASSET_NOT_IMAGE', message: `资源 ${asset.id} 的来源 ${asset.source} 不是已获准的图片` });
  }
}

function checkTable(item: Extract<ContentItem, { kind: 'table' }>, issues: ValidationIssue[]) {
  const width = item.headers.length;
  if (item.rows.some((row) => row.length !== width)) {
    issues.push({ code: 'TABLE_SHAPE', message: `表格 ${item.id} 的行列数不一致` });
  }
  if (new Set(item.headers).size !== width) issues.push({ code: 'TABLE_HEADERS', message: '表格列名不能重复。' });
  if (item.rows.length > 60) issues.push({ code: 'TABLE_BUDGET', message: `表格 ${item.id} 行数过多` });
}

function checkAssets(page: PageSpec, ctx: ValidationContext, issues: ValidationIssue[]) {
  for (const asset of page.assets) {
    if (!ctx.allowedRefs.has(asset.source)) {
      issues.push({ code: 'ASSET_NOT_ALLOWED', message: `资源 ${asset.id} 使用了未获准的材料 ${asset.source}` });
    }
    if (ctx.imageRefs && !ctx.imageRefs.has(asset.source)) {
      issues.push({ code: 'ASSET_NOT_IMAGE', message: `资源 ${asset.id} 的来源 ${asset.source} 不是已获准的图片` });
    }
    if (asset.crop) {
      const [x, y, w, h] = asset.crop;
      if (x + w > 100.01 || y + h > 100.01) {
        issues.push({ code: 'ASSET_CROP', message: `资源 ${asset.id} 的裁切范围越界` });
      }
    }
  }
}

function checkDataViews(page: PageSpec, contentIds: PageIndex['contentIds'], issues: ValidationIssue[]) {
  for (const scene of page.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type === 'dataview') {
        const item = contentIds.get(node.content);
        if (item?.kind !== 'table') return;
        const yIndex = node.y ? item.headers.indexOf(node.y) : 1;
        if (node.y && yIndex < 0) {
          issues.push({
            code: 'DATA_COLUMN',
            message: `数据视图 ${node.content} 找不到列「${node.y}」`,
            sceneId: scene.id,
          });
          return;
        }
        if (yIndex < 0 || yIndex >= item.headers.length) {
          issues.push({ code: 'DATA_COLUMN', message: `数据视图 ${node.content} 的纵列无效`, sceneId: scene.id });
          return;
        }
        if (node.view === 'bars' || node.view === 'share' || node.view === 'line' || node.view === 'points') {
          checkSeries(node, item, scene, yIndex, issues);
        }
      }
    });
  }
}

function checkSeries(
  node: Extract<StoryNode, { type: 'dataview' }>,
  item: Extract<ContentItem, { kind: 'table' }>,
  scene: Scene,
  yIndex: number,
  issues: ValidationIssue[]
) {
  const values = item.rows.map((row) => numeric(row[yIndex] ?? ''));
  if (values.some((value) => !value)) {
    issues.push({
      code: 'DATA_NUMERIC',
      message: `数据视图 ${node.content} 的列「${item.headers[yIndex]}」不是可绘制的数值，只能作为表格展示`,
      sceneId: scene.id,
    });
    return;
  }
  if (new Set(values.map((value) => value!.unit)).size > 1) {
    issues.push({ code: 'DATA_UNIT', message: '同一数据列中的单位必须一致。', sceneId: scene.id });
  }
  const parsed = values.map((value) => value!.value);
  if (node.view === 'line' || node.view === 'points') {
    const labels = item.rows.map((row) => row[0] ?? '');
    const xs = axisValues(labels);
    if (!xs || (node.view === 'line' && (xs.length < 2 || xs.some((x, i) => i > 0 && x <= xs[i - 1])))) {
      issues.push({
        code: 'DATA_AXIS',
        message: `数据视图 ${node.content} 的 {view:${node.view}} 需要日期或数值横轴，折线图需按递增顺序排列，横轴「${item.headers[0]}」不符合`,
        sceneId: scene.id,
      });
    }
  }
  if (node.view === 'share' && (!parsed.some((value) => value > 0) || parsed.some((value) => value < 0))) {
    issues.push({
      code: 'DATA_NEGATIVE',
      message: `数据视图 ${node.content} 的占比不能为负且合计须大于零`,
      sceneId: scene.id,
    });
  }
}

function checkCoverage(
  page: PageSpec,
  ctx: ValidationContext,
  { sceneIds, contentIds }: PageIndex,
  allowedLinkRefs: Set<string>,
  issues: ValidationIssue[]
) {
  // 来源链接
  if (page.sources) {
    for (const ref of page.sources) {
      if (!allowedLinkRefs.has(ref)) {
        issues.push({ code: 'SOURCE_NOT_ALLOWED', message: `来源 ${ref} 不在用户确认的公开来源中` });
      }
    }
  }
  // 覆盖范围
  for (const entry of page.coverage) {
    for (const sceneId of entry.scenes) {
      if (!sceneIds.has(sceneId)) {
        issues.push({ code: 'COVERAGE_SCENE', message: `要点 ${entry.point} 指向不存在的场景 ${sceneId}` });
      }
    }
  }
  if (ctx.requiredPoints && !ctx.relaxCoverage) {
    const covered = new Set(page.coverage.map((entry) => entry.point));
    for (const point of ctx.requiredPoints) {
      if (!covered.has(point.id)) {
        issues.push({
          code: 'COVERAGE_MISSING',
          message: `要点「${point.title}」尚未在任何场景中出现`,
          pointIds: [point.id],
        });
      }
    }
    const validIds = new Set(ctx.requiredPoints.map((point) => point.id));
    for (const entry of page.coverage) {
      if (!validIds.has(entry.point)) {
        issues.push({ code: 'COVERAGE_UNKNOWN', message: `覆盖表引用了未启用的要点 ${entry.point}` });
      }
    }
  }
  // 结尾与来源节点
  const ending = page.ending?.quote && contentIds.get(page.ending.quote);
  if (page.ending?.quote && (!ending || ending.kind !== 'text' || ending.role !== 'quote')) {
    issues.push({ code: 'ENDING_MISSING', message: `结尾必须引用已标记的原话： ${page.ending.quote}` });
  }
}

export function verifyQuotes(page: PageSpec, texts: Map<string, string>): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const item of page.content) {
    if (item.kind === 'table' || item.kind === 'stat') {
      const source = item.ref && texts.get(item.ref);
      if (!source || !supportedData(item, source)) {
        issues.push({ code: 'DATA_SOURCE', message: '数据 ' + item.id + ' 缺少原文依据或与来源数值不一致。' });
      }
    }
    if (item.kind !== 'text') continue;
    if (item.role === 'quote') {
      if (!item.ref) {
        issues.push({ code: 'QUOTE_NO_REF', message: `原话「${item.id}」没有标注来源` });
        continue;
      }
      const source = texts.get(item.ref);
      if (source === undefined) {
        issues.push({ code: 'QUOTE_NO_SOURCE', message: `原话「${item.id}」的来源 ${item.ref} 不在已确认材料中` });
        continue;
      }
      const needle = normalizeQuoteText(item.text);
      const hay = normalizeQuoteText(source);
      if (!needle || !hay.includes(needle)) {
        issues.push({
          code: 'QUOTE_MISMATCH',
          message: `原话「${item.id}」与来源 ${item.ref} 的原文不一致，请改成 paraphrase 或引用原文。`,
        });
      }
    }
    if (item.role === 'paraphrase' && !item.ref) {
      issues.push({ code: 'PARAPHRASE_NO_REF', message: `改写「${item.id}」需要标注依据的材料编号。` });
    }
  }
  return issues;
}

// 导出前裁剪：移除未被任何场景引用、也不属于结尾的内容与资源，防止旧版/取消项留在源码中。
export function prunePage(page: PageSpec): PageSpec {
  const usedContent = new Set<string>();
  const usedScenes = new Set(page.scenes.map((scene) => scene.id));
  for (const scene of page.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      for (const ref of contentRefs(node)) usedContent.add(ref);
      if (node.type === 'list') for (const entry of node.items) if (entry.content) usedContent.add(entry.content);
    });
  }
  if (page.ending?.quote) usedContent.add(page.ending.quote);
  const content = page.content.filter((item) => usedContent.has(item.id));
  for (const item of content) {
    if (item.kind === 'image') usedContent.add(`asset:${item.asset}`);
  }
  const assets = page.assets.filter((asset) => usedContent.has(`asset:${asset.id}`));
  let usesDefaultLinks = false;
  const remainingNodes = new Set<string>();
  for (const scene of page.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.id) remainingNodes.add(node.id);
      if (node.type === 'sources' && !node.items) usesDefaultLinks = true;
    });
  }
  const interactions = (page.interactions ?? []).flatMap<Interaction>((interaction) => {
    if (interaction.kind === 'hover' || interaction.kind === 'scroll') {
      if (!remainingNodes.has(interaction.target)) return [];
      const bindings = interaction.bindings.filter((binding) => remainingNodes.has(binding.target));
      return bindings.length ? [{ ...interaction, bindings }] : [];
    }
    const used = page.scenes.some((scene) => {
      let found = false;
      walkNodes(scene.layout, ({ node }) => {
        if (node.type === 'control' && node.interaction === interaction.id) found = true;
      });
      return found;
    });
    if (!used) return [];
    const bindings = interaction.bindings.filter((binding) => remainingNodes.has(binding.target));
    return [{ ...interaction, bindings }];
  });
  return {
    ...page,
    content,
    assets,
    interactions: interactions.length ? interactions : undefined,
    sources: usesDefaultLinks ? page.sources : undefined,
    coverage: page.coverage
      .map((entry) => ({ point: entry.point, scenes: entry.scenes.filter((sceneId) => usedScenes.has(sceneId)) }))
      .filter((entry) => entry.scenes.length > 0),
  };
}
