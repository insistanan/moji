import { z } from 'zod';
import { mermaidLimits } from '../visual/mermaid.ts';
import { visualViewSchema, type VisualView } from '../visual/resource.ts';

// PageSpec v1：作品协议。只描述可执行能力，拒绝未知字段、自由 HTML、脚本、内联样式与外链输入。
export const storyLimits = {
  scenes: 12,
  depth: 5,
  nodes: 400,
  sceneNodes: 160,
  bindings: 60,
  interactions: 12,
  content: 80,
  assets: 10,
  text: 40000,
  points: 8,
  sceneText: 6000,
} as const;

const idPattern = /^[a-z][a-z0-9-]{1,31}$/;
export const storyId = z.string().regex(idPattern, 'id 需以小写字母开头，只含小写字母、数字和连字符，2–32 位');
export const refId = z.string().regex(/^[a-z]\d{1,4}$/, '材料编号格式应为 t1、i2、s3 这类短编号');
export const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, '颜色需为 #RRGGBB');
export const toneSchema = z.enum(['ink', 'accent', 'accent2', 'muted', 'paper']);
export type Tone = z.infer<typeof toneSchema>;
export const textRoles = ['quote', 'paraphrase', 'claim', 'title', 'transition', 'note', 'inference'] as const;
export type TextRole = (typeof textRoles)[number];

const point = z.tuple([z.number().finite().min(0).max(200), z.number().finite().min(0).max(200)]);
const percent = z.number().finite().min(0).max(100);

export const artSchema = z.strictObject({
  palette: z.strictObject({
    paper: hexColor,
    ink: hexColor,
    accent: hexColor,
    accent2: hexColor,
    muted: hexColor,
    surface: hexColor,
  }),
  display: z.enum(['serif', 'sans', 'hand', 'mono']),
  body: z.enum(['serif', 'sans']),
  scale: z.enum(['quiet', 'balanced', 'dramatic', 'poster']),
  space: z.enum(['airy', 'normal', 'dense']),
  radius: z.enum(['sharp', 'soft', 'round']),
  texture: z.enum(['none', 'paper', 'grid', 'dots', 'wash']),
  stroke: z.enum(['thin', 'regular', 'bold']),
});
export type Art = z.infer<typeof artSchema>;

export const contentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    id: storyId,
    role: z.enum(textRoles),
    text: z.string().min(1).max(2000),
    ref: refId.optional(),
    source: z.string().max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('table'),
    id: storyId,
    caption: z.string().max(160).optional(),
    headers: z.array(z.string().max(40)).min(2).max(6),
    rows: z
      .array(z.array(z.string().max(80)).min(2).max(6))
      .min(1)
      .max(60),
    unit: z.string().max(16).optional(),
    source: z.string().max(80).optional(),
    ref: refId.optional(),
  }),
  z.strictObject({
    kind: z.literal('formula'),
    id: storyId,
    tex: z.string().max(2000),
    ref: refId.optional(),
  }),
  z.strictObject({
    kind: z.literal('code'),
    id: storyId,
    language: z
      .string()
      .max(24)
      .regex(/^[\w+#.-]*$/),
    code: z.string().max(6000),
    ref: refId.optional(),
  }),
  z.strictObject({
    kind: z.literal('mermaid'),
    id: storyId,
    code: z.string().min(1).max(mermaidLimits.chars),
    alt: z.string().min(1).max(160),
    caption: z.string().max(200).optional(),
    ref: refId.optional(),
  }),
  z.strictObject({
    kind: z.literal('image'),
    id: storyId,
    asset: storyId,
    alt: z.string().min(1).max(160),
    caption: z.string().max(200).optional(),
    ref: refId.optional(),
  }),
  z.strictObject({
    kind: z.literal('stat'),
    id: storyId,
    value: z.string().min(1).max(24),
    unit: z.string().max(12).optional(),
    label: z.string().min(1).max(60),
    source: z.string().max(80).optional(),
    ref: refId.optional(),
  }),
]);
export type ContentItem = z.infer<typeof contentSchema>;

export const assetSchema = z.strictObject({
  id: storyId,
  source: refId,
  alt: z.string().min(1).max(160),
  focus: z.tuple([percent, percent]).optional(),
  crop: z
    .tuple([percent, percent, z.number().finite().min(1).max(100), z.number().finite().min(1).max(100)])
    .optional(),
});
export type StoryAsset = z.infer<typeof assetSchema>;

export interface NodeBase {
  id?: string;
  span?: number;
  start?: number;
  row?: number;
  rowSpan?: number;
  mSpan?: number;
  mStart?: number;
  mOrder?: number;
  tone?: Tone;
}
export type Gap = 'none' | 'sm' | 'md' | 'lg';
export type ShapeKind = 'line' | 'arrow' | 'curve' | 'underline' | 'path' | 'rect' | 'ring' | 'dot';
export type TextVariant = 'display' | 'title' | 'lead' | 'body' | 'quote' | 'label' | 'caption' | 'eyebrow' | 'numeral';

export type LeafNode = NodeBase &
  (
    | {
        type: 'text';
        variant: TextVariant;
        content?: string;
        text?: string;
        title?: string;
        role?: TextRole;
        ref?: string;
        source?: string;
        size?: 'sm' | 'md' | 'lg' | 'xl';
        align?: 'left' | 'center' | 'right';
        font?: 'display' | 'body' | 'hand' | 'mono';
      }
    | {
        type: 'figure';
        content: string;
        frame?: 'plain' | 'bleed' | 'card' | 'circle' | 'frame';
        ratio?: 'auto' | '1/1' | '4/3' | '3/4' | '16/9' | '3/2' | '2/3';
        caption?: 'below' | 'over' | 'side' | 'none';
        size?: 'sm' | 'md' | 'lg' | 'full';
      }
    | {
        type: 'shape';
        shape: ShapeKind;
        from?: [number, number];
        to?: [number, number];
        points?: [number, number][];
        bend?: number;
        radius?: number;
        closed?: boolean;
        fill?: boolean;
        stroke?: Tone;
        weight?: 'thin' | 'regular' | 'bold';
        viewBox?: 'wide' | 'square' | 'tall';
      }
    | { type: 'badge'; text: string; tone?: Tone }
    | { type: 'stat'; content: string; label?: string; align?: 'left' | 'center' | 'right' }
    | {
        type: 'dataview';
        content: string;
        view: 'bars' | 'line' | 'points' | 'share' | 'table';
        y?: string;
        title?: string;
        alt?: string;
      }
    | { type: 'formula'; content: string; display?: boolean }
    | { type: 'code'; content: string; label?: string }
    | { type: 'diagram'; content: string; size?: 'sm' | 'md' | 'lg' | 'full' }
    | {
        type: 'list';
        variant?: 'plain' | 'lined' | 'numbered';
        items: { text: string; ref?: string; content?: string }[];
      }
    | { type: 'sources'; items?: string[]; label?: string }
    | { type: 'spacer'; size: 'sm' | 'md' | 'lg' | 'xl' }
    | {
        type: 'visual';
        ref: string;
        view?: VisualView;
        column?: string;
        title?: string;
        caption?: string;
        size?: 'md' | 'lg' | 'full';
      }
    | { type: 'control'; interaction: string; variant?: 'pills' | 'tabs' | 'cards' | 'segments' | 'links' | 'range' }
  );

export type ContainerNode = NodeBase &
  (
    | {
        type: 'grid';
        columns?: number;
        rows?: number;
        gap?: Gap;
        align?: 'start' | 'center' | 'end' | 'stretch';
        items: StoryNode[];
      }
    | {
        type: 'stack';
        direction: 'row' | 'column';
        gap?: Gap;
        align?: 'start' | 'center' | 'end' | 'stretch';
        justify?: 'start' | 'center' | 'end' | 'between';
        wrap?: boolean;
        items: StoryNode[];
      }
    | {
        type: 'split';
        ratio?: 'even' | 'left' | 'right';
        gap?: Gap;
        collapse?: 'stack' | 'keep';
        first: StoryNode;
        second: StoryNode;
        reverseMobile?: boolean;
      }
    | {
        type: 'layers';
        ratio?: 'auto' | 'wide' | 'tall' | 'square';
        items: {
          node: StoryNode;
          layer?: 'base' | 'over';
          x?: number;
          y?: number;
          width?: number;
          align?: 'left' | 'center' | 'right';
        }[];
      }
    | {
        type: 'sticky';
        visual: StoryNode;
        steps: StoryNode[];
        side?: 'left' | 'right';
        length?: 'short' | 'medium' | 'long';
        mobileSticky?: boolean;
      }
    | { type: 'rail'; label?: string; items: StoryNode[] }
    | { type: 'details'; summary: string; open?: boolean; content: StoryNode }
  );

export type StoryNode = LeafNode | ContainerNode;

const base = {
  id: storyId.optional(),
  span: z.number().int().min(1).max(12).optional(),
  start: z.number().int().min(1).max(12).optional(),
  row: z.number().int().min(1).max(8).optional(),
  rowSpan: z.number().int().min(1).max(6).optional(),
  mSpan: z.number().int().min(1).max(4).optional(),
  mStart: z.number().int().min(1).max(4).optional(),
  mOrder: z.number().int().min(-20).max(40).optional(),
  tone: toneSchema.optional(),
};

export const storyNode: z.ZodType<StoryNode> = z.lazy(() => nodeSchema) as z.ZodType<StoryNode>;

const gap = z.enum(['none', 'sm', 'md', 'lg']);
const items = z.array(storyNode).min(1).max(24);

export const nodeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('grid'),
    columns: z.number().int().min(1).max(12).optional(),
    rows: z.number().int().min(0).max(8).optional(),
    gap: gap.optional(),
    align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
    items,
  }),
  z.strictObject({
    ...base,
    type: z.literal('stack'),
    direction: z.enum(['row', 'column']),
    gap: gap.optional(),
    align: z.enum(['start', 'center', 'end', 'stretch']).optional(),
    justify: z.enum(['start', 'center', 'end', 'between']).optional(),
    wrap: z.boolean().optional(),
    items,
  }),
  z.strictObject({
    ...base,
    type: z.literal('split'),
    ratio: z.enum(['even', 'left', 'right']).optional(),
    gap: gap.optional(),
    collapse: z.enum(['stack', 'keep']).optional(),
    first: storyNode,
    second: storyNode,
    reverseMobile: z.boolean().optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('layers'),
    ratio: z.enum(['auto', 'wide', 'tall', 'square']).optional(),
    items: z
      .array(
        z.strictObject({
          node: storyNode,
          layer: z.enum(['base', 'over']).optional(),
          x: z.number().finite().min(-20).max(80).optional(),
          y: z.number().finite().min(-20).max(80).optional(),
          width: z.number().finite().min(10).max(100).optional(),
          align: z.enum(['left', 'center', 'right']).optional(),
        })
      )
      .min(1)
      .max(6),
  }),
  z.strictObject({
    ...base,
    type: z.literal('sticky'),
    visual: storyNode,
    steps: z.array(storyNode).min(1).max(8),
    side: z.enum(['left', 'right']).optional(),
    length: z.enum(['short', 'medium', 'long']).optional(),
    mobileSticky: z.boolean().optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('rail'),
    label: z.string().max(60).optional(),
    items: z.array(storyNode).min(1).max(12),
  }),
  z.strictObject({
    ...base,
    type: z.literal('details'),
    summary: z.string().min(1).max(80),
    open: z.boolean().optional(),
    content: storyNode,
  }),
  z.strictObject({
    ...base,
    type: z.literal('text'),
    variant: z.enum(['display', 'title', 'lead', 'body', 'quote', 'label', 'caption', 'eyebrow', 'numeral']),
    content: storyId.optional(),
    text: z.string().min(1).max(2000).optional(),
    title: z.string().min(1).max(120).optional(),
    role: z.enum(textRoles).optional(),
    ref: refId.optional(),
    source: z.string().max(80).optional(),
    size: z.enum(['sm', 'md', 'lg', 'xl']).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    font: z.enum(['display', 'body', 'hand', 'mono']).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('figure'),
    content: storyId,
    frame: z.enum(['plain', 'bleed', 'card', 'circle', 'frame']).optional(),
    ratio: z.enum(['auto', '1/1', '4/3', '3/4', '16/9', '3/2', '2/3']).optional(),
    caption: z.enum(['below', 'over', 'side', 'none']).optional(),
    size: z.enum(['sm', 'md', 'lg', 'full']).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('shape'),
    shape: z.enum(['line', 'arrow', 'curve', 'underline', 'path', 'rect', 'ring', 'dot']),
    from: point.optional(),
    to: point.optional(),
    points: z.array(point).min(2).max(24).optional(),
    bend: z.number().finite().min(-100).max(100).optional(),
    radius: z.number().finite().min(1).max(100).optional(),
    closed: z.boolean().optional(),
    fill: z.boolean().optional(),
    stroke: toneSchema.optional(),
    weight: z.enum(['thin', 'regular', 'bold']).optional(),
    viewBox: z.enum(['wide', 'square', 'tall']).optional(),
  }),
  z.strictObject({ ...base, type: z.literal('badge'), text: z.string().min(1).max(8) }),
  z.strictObject({
    ...base,
    type: z.literal('stat'),
    content: storyId,
    label: z.string().max(80).optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('dataview'),
    content: storyId,
    view: z.enum(['bars', 'line', 'points', 'share', 'table']),
    y: z.string().max(40).optional(),
    title: z.string().max(80).optional(),
    alt: z.string().max(240).optional(),
  }),
  z.strictObject({ ...base, type: z.literal('formula'), content: storyId, display: z.boolean().optional() }),
  z.strictObject({ ...base, type: z.literal('code'), content: storyId, label: z.string().max(60).optional() }),
  z.strictObject({
    ...base,
    type: z.literal('diagram'),
    content: storyId,
    size: z.enum(['sm', 'md', 'lg', 'full']).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('list'),
    variant: z.enum(['plain', 'lined', 'numbered']).optional(),
    items: z
      .array(z.strictObject({ text: z.string().min(1).max(400), ref: refId.optional(), content: storyId.optional() }))
      .min(1)
      .max(12),
  }),
  z.strictObject({
    ...base,
    type: z.literal('sources'),
    items: z.array(refId).min(1).max(12).optional(),
    label: z.string().max(40).optional(),
  }),
  z.strictObject({ ...base, type: z.literal('spacer'), size: z.enum(['sm', 'md', 'lg', 'xl']) }),
  z.strictObject({
    ...base,
    type: z.literal('visual'),
    ref: refId,
    view: visualViewSchema.optional(),
    column: z.string().min(1).max(40).optional(),
    title: z.string().min(1).max(80).optional(),
    caption: z.string().max(160).optional(),
    size: z.enum(['md', 'lg', 'full']).optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('control'),
    interaction: storyId,
    variant: z.enum(['pills', 'tabs', 'cards', 'segments', 'links', 'range']).optional(),
  }),
]);

export const stateValue = z.union([z.string().max(32), z.number().finite(), z.boolean()]);
export type StateValue = z.infer<typeof stateValue>;

export const bindingSchema = z.strictObject({
  target: storyId,
  when: z
    .strictObject({
      interaction: storyId,
      is: stateValue.optional(),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
    })
    .optional(),
  apply: z
    .strictObject({
      opacity: z.number().finite().min(0).max(1).optional(),
      x: z.number().finite().min(-100).max(100).optional(),
      y: z.number().finite().min(-100).max(100).optional(),
      scale: z.number().finite().min(0.5).max(1.5).optional(),
      rotate: z.number().finite().min(-30).max(30).optional(),
      draw: z.number().finite().min(0).max(1).optional(),
      show: z.boolean().optional(),
      emphasis: z.boolean().optional(),
      dim: z.boolean().optional(),
      tone: toneSchema.optional(),
    })
    .refine((value) => {
      const present = Object.entries(value).filter(([, item]) => item !== undefined);
      if (!present.length) return false;
      return value.show === undefined || present.length === 1;
    }, 'apply 至少设置一项，show 只能单独使用'),
});
export type Binding = z.infer<typeof bindingSchema>;

export const interactionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: storyId,
    kind: z.literal('choice'),
    label: z.string().min(1).max(80),
    options: z
      .array(
        z.strictObject({
          value: z
            .string()
            .min(1)
            .max(32)
            .regex(/^[\w-]+$/),
          label: z.string().min(1).max(80),
          hint: z.string().max(120).optional(),
        })
      )
      .min(2)
      .max(6),
    default: z.string().max(32),
    bindings: z.array(bindingSchema).max(12),
  }),
  z.strictObject({
    id: storyId,
    kind: z.literal('range'),
    label: z.string().min(1).max(80),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().finite().positive(),
    default: z.number().finite(),
    unit: z.string().max(8).optional(),
    bindings: z.array(bindingSchema).max(12),
  }),
  z.strictObject({
    id: storyId,
    kind: z.literal('toggle'),
    label: z.string().min(1).max(80),
    onLabel: z.string().max(40).optional(),
    offLabel: z.string().max(40).optional(),
    default: z.boolean(),
    bindings: z.array(bindingSchema).max(12),
  }),
  z.strictObject({
    id: storyId,
    kind: z.literal('hover'),
    target: storyId,
    bindings: z.array(bindingSchema).max(12).min(1),
  }),
  z.strictObject({
    id: storyId,
    kind: z.literal('scroll'),
    target: storyId,
    steps: z
      .array(
        z.strictObject({
          at: z.number().finite().min(0).max(1),
          value: z
            .string()
            .min(1)
            .max(32)
            .regex(/^[\w-]+$/),
        })
      )
      .min(2)
      .max(8),
    bindings: z.array(bindingSchema).max(12).min(1),
  }),
]);
export type Interaction = z.infer<typeof interactionSchema>;

export const sceneSchema = z.strictObject({
  id: storyId,
  name: z.string().min(1).max(24),
  intent: z.string().max(160).optional(),
  background: z.enum(['paper', 'surface', 'ink', 'accent', 'wash']).optional(),
  pad: z.enum(['none', 'sm', 'md', 'lg']).optional(),
  height: z.enum(['auto', 'screen', 'tall']).optional(),
  motion: z
    .strictObject({
      enter: z.enum(['none', 'rise', 'fade', 'scale', 'wipe']),
      delayMs: z.number().int().min(0).max(600).optional(),
      durationMs: z.number().int().min(200).max(900).optional(),
    })
    .optional(),
  layout: storyNode,
});
export type Scene = z.infer<typeof sceneSchema>;

export const pageSpecSchema = z.strictObject({
  version: z.literal(1),
  title: z.string().trim().min(1).max(60),
  summary: z.string().max(200).optional(),
  lang: z.enum(['zh-CN', 'zh-TW', 'en']).optional(),
  art: artSchema,
  content: z.array(contentSchema).max(storyLimits.content),
  assets: z.array(assetSchema).max(storyLimits.assets),
  scenes: z.array(sceneSchema).min(1).max(storyLimits.scenes),
  interactions: z.array(interactionSchema).max(storyLimits.interactions).optional(),
  coverage: z
    .array(z.strictObject({ point: z.string().max(16), scenes: z.array(storyId).min(1).max(8) }))
    .max(storyLimits.points),
  sources: z.array(refId).max(12).optional(),
  ending: z
    .strictObject({
      quote: storyId.optional(),
      signature: z.string().max(60).optional(),
      note: z.string().max(120).optional(),
    })
    .optional(),
  motion: z.enum(['full', 'subtle']).optional(),
});
export type PageSpec = z.infer<typeof pageSpecSchema>;
