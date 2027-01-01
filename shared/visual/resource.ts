import { z } from 'zod';
import { presentation, type Presentation } from './content.ts';
import { chartOptions, relationEdges, type Chart, type TableData } from './table.ts';
import { isSupportedMermaid } from './mermaid.ts';
import { detectVisualClues, mergeVisualClues, type VisualClue } from './visuals.ts';

// 从原文按需提取资源描述与校验后的内容。原文与材料编号是唯一真相；这里不保存第二份可写数据。
export const visualViewSchema = z.enum([
  'table',
  'matrix',
  'line',
  'scatter',
  'bars',
  'share',
  'changes',
  'steps',
  'timeline',
  'metrics',
  'diagram',
  'tree',
  'outline',
  'workflow',
  'facts',
  'comparison',
  'checklist',
  'palette',
]);
export type VisualView = z.infer<typeof visualViewSchema>;

export const resourceDescriptorSchema = z.strictObject({
  kind: z.enum(['table', 'view', 'mermaid', 'code']),
  type: z.string().max(24),
  views: z.array(visualViewSchema).max(12),
  columns: z.array(z.string().max(80)).max(12).optional(),
  nodes: z.number().int().nonnegative().max(1000).optional(),
  edges: z.number().int().nonnegative().max(1000).optional(),
  rows: z.number().int().nonnegative().max(12000).optional(),
});
export type ResourceDescriptor = z.infer<typeof resourceDescriptorSchema>;

export type VisualResource =
  | {
      kind: 'view';
      type: Presentation['type'];
      presentation: Presentation;
      views: VisualView[];
      defaultView: VisualView;
    }
  | {
      kind: 'table';
      data: TableData;
      chart?: Chart;
      views: VisualView[];
      defaultView: VisualView;
    }
  | { kind: 'mermaid'; code: string; alt?: string; views: VisualView[]; defaultView: VisualView }
  | { kind: 'code'; language: string; code: string; views: VisualView[]; defaultView: VisualView };

export type MarkdownBlock = { kind: 'prose' | 'fence' | 'table'; text: string; language?: string };

type Line = { start: number; end: number; text: string };
const fenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const delimiterRow = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;

function linesOf(text: string): Line[] {
  const result: Line[] = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i !== text.length && text[i] !== '\n') continue;
    result.push({ start, end: i, text: text.slice(start, i).replace(/\r$/, '') });
    start = i + 1;
  }
  return result;
}

function unescapedPipes(line: string) {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') count++;
  }
  return count;
}

function splitRow(line: string) {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && value[value.length - 2] !== '\\') value = value.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && value[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (char === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function fenceBlock(lines: Line[], text: string, index: number) {
  const open = fenceOpen.exec(lines[index].text);
  if (!open) return;
  const marker = open[1];
  const char = marker[0];
  const language = open[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  for (let j = index + 1; j < lines.length; j++) {
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j].text);
    if (!close || close[1][0] !== char || close[1].length < marker.length) continue;
    return {
      block: {
        kind: 'fence' as const,
        language,
        text: text.slice(lines[index].start, lines[j].end),
      } satisfies MarkdownBlock,
      next: j + 1,
    };
  }
}

function tableBlock(lines: Line[], text: string, index: number) {
  const header = lines[index]?.text ?? '';
  const delimiter = lines[index + 1]?.text ?? '';
  if ((header.match(/\|/g) ?? []).length < 1 || !delimiterRow.test(delimiter)) return;
  const headerCells = splitRow(header);
  const delimiterCells = splitRow(delimiter);
  if (headerCells.length < 2 || headerCells.length !== delimiterCells.length) return;
  let last = index + 1;
  for (let j = index + 2; j < lines.length; j++) {
    const line = lines[j].text;
    if (!line.includes('|') || fenceOpen.test(line)) break;
    if (unescapedPipes(line) < 1) break;
    last = j;
  }
  return {
    block: { kind: 'table' as const, text: text.slice(lines[index].start, lines[last].end) } satisfies MarkdownBlock,
    next: last + 1,
  };
}

// 按原文位置产出不重叠的块：完整围栏、GFM 表格与其余正文；未闭合围栏保持正文。
export function scanMarkdown(text: string): MarkdownBlock[] {
  return scanBlocks(text, true);
}

function scanBlocks(text: string, readCitations: boolean): MarkdownBlock[] {
  const lines = linesOf(text);
  const blocks: MarkdownBlock[] = [];
  let proseStart = 0;
  let index = 0;
  const flushProse = (end: number) => {
    const slice = text.slice(proseStart, end).trim();
    if (slice) blocks.push({ kind: 'prose', text: slice });
  };
  while (index < lines.length) {
    const block = fenceBlock(lines, text, index) ?? tableBlock(lines, text, index);
    if (block) {
      flushProse(lines[index].start);
      blocks.push(block.block);
      index = block.next;
      proseStart = lines[index]?.start ?? text.length;
      continue;
    }
    // 未闭合围栏及其内部的伪表格都保留为正文。
    if (fenceOpen.test(lines[index].text)) break;
    // 只解开墨叽主动引用的一层前缀。围栏的内部由 fenceBlock 整体消费。
    if (readCitations && /^【引用：.*】$/.test(lines[index].text) && lines[index + 1]?.text.startsWith('> ')) {
      flushProse(lines[index].end);
      const body: string[] = [];
      index++;
      while (lines[index]?.text.startsWith('> ')) {
        body.push(lines[index].text.slice(2));
        index++;
      }
      blocks.push(...scanBlocks(body.join('\n'), false));
      proseStart = lines[index]?.start ?? text.length;
      continue;
    }
    index++;
  }
  flushProse(text.length);
  return blocks;
}

export function fenceContent(text: string) {
  const lines = linesOf(text.trim());
  if (lines.length < 2) return;
  return lines
    .slice(1, -1)
    .map((line) => line.text)
    .join('\n');
}

export function parseMarkdownTable(text: string): TableData | undefined {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (lines.length < 2) return;
  const headers = splitRow(lines[0]);
  if (headers.length < 2 || !delimiterRow.test(lines[1]) || splitRow(lines[1]).length !== headers.length) return;
  const rows: string[][] = [];
  for (const line of lines.slice(2)) {
    if (!line) continue;
    const cells = splitRow(line);
    if (cells.length !== headers.length) return;
    rows.push(cells);
  }
  return { headers, rows };
}

function viewResource(block: Presentation): VisualResource {
  const defaultView = block.type;
  const views: VisualView[] = [defaultView];
  if (block.type === 'tree') views.push('outline');
  if (block.type === 'workflow' && block.steps?.length) views.push('steps');
  views.push('table');
  return { kind: 'view', type: block.type, presentation: block, views, defaultView };
}

export function resourceFromMarkdown(text: string): VisualResource | undefined {
  const blocks = scanMarkdown(text);
  const [structural] = blocks;
  if (blocks.length !== 1 || structural.kind === 'prose') return;
  if (structural.kind === 'table') {
    const data = parseMarkdownTable(structural.text);
    if (!data) return;
    const chart = chartOptions(data);
    const views: VisualView[] = chart?.options ?? ['table'];
    return { kind: 'table', data, chart, views, defaultView: views[0] };
  }
  if (structural.kind !== 'fence') return;
  const code = fenceContent(structural.text);
  if (code === undefined) return;
  if (structural.language === 'view') {
    let input: unknown;
    try {
      input = JSON.parse(code);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return;
    }
    const parsed = presentation.safeParse(input);
    if (!parsed.success) return;
    return viewResource(parsed.data);
  }
  if (structural.language === 'mermaid') {
    if (!isSupportedMermaid(code)) return;
    return { kind: 'mermaid', code, views: ['diagram'], defaultView: 'diagram' };
  }
  if (structural.language) {
    return { kind: 'code', language: structural.language, code, views: [], defaultView: 'table' };
  }
}

export function describeResource(resource: VisualResource): ResourceDescriptor {
  if (resource.kind === 'table') {
    return {
      kind: 'table',
      type: resource.chart ? 'table-chart' : 'table',
      views: resource.views,
      columns: resource.data.headers.slice(0, 12).map((header) => header.slice(0, 80)),
      rows: resource.data.rows.length,
    };
  }
  if (resource.kind === 'view') {
    const block = resource.presentation;
    if (block.type === 'tree') {
      return { kind: 'view', type: block.type, views: resource.views, nodes: block.nodes.length };
    }
    if (block.type === 'workflow') {
      return {
        kind: 'view',
        type: block.type,
        views: resource.views,
        nodes: block.nodes.length,
        edges: block.edges.length,
      };
    }
    return { kind: 'view', type: block.type, views: resource.views };
  }
  if (resource.kind === 'mermaid') return { kind: 'mermaid', type: 'mermaid', views: resource.views };
  return { kind: 'code', type: (resource.language || 'text').slice(0, 24), views: [] };
}

export function materialClues(text: string, resource?: VisualResource) {
  return mergeVisualClues([detectVisualClues(text), resource && resourceClues(resource)]);
}

function resourceClues(resource: VisualResource): VisualClue[] {
  if (resource.kind === 'table') {
    const clues: VisualClue[] = ['data'];
    if (resource.views.includes('matrix')) clues.push('matrix');
    if (resource.views.includes('timeline')) clues.push('timeline');
    if (resource.views.includes('steps')) clues.push('steps');
    if (resource.views.includes('changes') || resource.views.includes('scatter')) clues.push('compare');
    if (relationEdges(resource.data)) clues.push('structure');
    return clues;
  }
  if (resource.kind !== 'view') return resource.kind === 'mermaid' ? ['structure'] : [];
  switch (resource.presentation.type) {
    case 'tree':
      return ['structure'];
    case 'workflow':
      return resource.presentation.steps?.length ? ['structure', 'steps'] : ['structure'];
    case 'timeline':
      return ['timeline'];
    case 'comparison':
      return ['compare'];
    case 'metrics':
    case 'bars':
      return ['data'];
    case 'facts':
      return ['structure'];
    default:
      return [];
  }
}

function graphTable(block: Extract<Presentation, { type: 'tree' | 'workflow' }>): TableData {
  const nodes = 'nodes' in block ? block.nodes : [];
  const name = (id: string) => nodes.find((item) => item.id === id)?.label ?? id;
  switch (block.type) {
    case 'tree':
      return {
        headers: ['节点', '职责', '说明', '上级'],
        rows: block.nodes.map((item) => [
          item.label,
          item.role ?? '',
          item.note ?? '',
          item.parent ? name(item.parent) : '—',
        ]),
      };
    case 'workflow':
      return {
        headers: ['节点', '职责', '说明', '指向'],
        rows: block.nodes.map((item) => [
          item.label,
          item.role ?? '',
          item.note ?? '',
          edgesText(block.edges, item.id, name) || '—',
        ]),
      };
  }
}
export function resourceTable(resource: VisualResource): TableData {
  if (resource.kind === 'table') return resource.data;
  if (resource.kind === 'mermaid')
    return { headers: ['图表', '源码'], rows: [[resource.alt ?? 'Mermaid', resource.code]] };
  if (resource.kind === 'code') return { headers: ['语言', '代码'], rows: [[resource.language, resource.code]] };
  const block = resource.presentation;
  switch (block.type) {
    case 'tree':
    case 'workflow':
      return graphTable(block);
    case 'timeline':
      return {
        headers: ['时间', '事件', '说明'],
        rows: block.items.map((item) => [item.label, item.title, item.text]),
      };
    case 'metrics':
      return {
        headers: ['指标', '当前值', '界限', '方向', '说明'],
        rows: block.items.map((item) => [
          item.label,
          item.value,
          item.limit !== undefined ? `${item.limit}${item.unit ?? ''}` : '—',
          item.direction === 'atLeast' ? '不低于' : item.direction === 'atMost' ? '不高于' : '—',
          item.note ?? '',
        ]),
      };
    case 'facts':
      return {
        headers: ['类型', '标题', '内容'],
        rows: block.items.map((item) => [
          item.kind === 'fact' ? '事实' : item.kind === 'exception' ? '例外' : '下一步',
          item.label ?? '',
          item.text,
        ]),
      };
    case 'comparison':
      return {
        headers: ['方案', '说明', '要点'],
        rows: block.items.map((item) => [item.title, item.text, item.points.join('；')]),
      };
    case 'checklist':
      return { headers: ['事项'], rows: block.items.map((item) => [item]) };
    case 'bars':
      return { headers: ['项目', '数值'], rows: block.items.map((item) => [item.label, `${item.value}${block.unit}`]) };
    case 'palette':
      return { headers: ['名称', '色值'], rows: block.items.map((item) => [item.label, item.value]) };
  }
}

function edgesText(
  edges: Extract<Presentation, { type: 'workflow' }>['edges'],
  id: string,
  name: (id: string) => string
) {
  return edges
    .filter((edge) => edge.from === id)
    .map((edge) => `${name(edge.to)}${edge.label ? `（${edge.label}）` : ''}`)
    .join('、');
}
