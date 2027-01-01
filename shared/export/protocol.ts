import { z } from 'zod';
import { pageSpecSchema, refId, storyId } from './page.ts';
import { visualClueSchema } from '../visual/visuals.ts';
import { resourceDescriptorSchema, visualViewSchema } from '../visual/resource.ts';
import { choice } from '../settings/model.ts';
import { imageId } from '../media/images.ts';

export const exportModes = ['story', 'explainer'] as const;
export const exportModeSchema = z.enum(exportModes);
export type ExportMode = z.infer<typeof exportModeSchema>;
export function modeOf(value: { mode?: ExportMode } | undefined): ExportMode {
  return value?.mode ?? 'story';
}

// 轻量协议：工具入参、来源清单、提案、确认、任务与错误。PageSpec 只在独立设计请求中使用。

export const exportScopeKinds = ['conversation', 'recent', 'messages', 'selection'] as const;
export type ExportScopeKind = (typeof exportScopeKinds)[number];

export const snapshotEntrySchema = z.strictObject({
  role: z.enum(['提问', '回答', '图片', '来源']),
  turn: z.number().int().nonnegative().max(10000),
  text: z.string().max(30000),
  links: z.array(z.string().max(500)).max(80).optional(),
  images: z.array(z.string().regex(imageId)).max(24).default([]),
  messageId: z.string().max(128).optional(),
});
export type SnapshotEntry = z.infer<typeof snapshotEntrySchema>;

export const exportScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation') }),
  z.strictObject({ kind: z.literal('recent'), turns: z.number().int().min(1).max(20).default(6) }),
  z.strictObject({
    kind: z.literal('messages'),
    messageIds: z
      .array(z.string().regex(/^[\w-]{1,128}$/))
      .min(1)
      .max(80),
  }),
  z.strictObject({
    kind: z.literal('selection'),
    entries: z.array(snapshotEntrySchema).min(1).max(24),
    fromMessageIds: z
      .array(z.string().regex(/^[\w-]{1,128}$/))
      .max(24)
      .optional(),
  }),
]);
export type ExportScope = z.infer<typeof exportScopeSchema>;

export const sourceItemSchema = z.strictObject({
  ref: refId,
  kind: z.enum(['text', 'image', 'link', 'attachment']),
  role: z.enum(['提问', '回答', '图片', '来源', '附件']),
  title: z.string().max(120),
  summary: z.string().max(220),
  text: z.string().max(12000).optional(),
  imageId: z.string().max(80).optional(),
  width: z.number().int().positive().max(20000).optional(),
  height: z.number().int().positive().max(20000).optional(),
  url: z.string().max(500).optional(),
  messageId: z.string().max(128),
  block: z.number().int().nonnegative().max(2000),
  segment: z.number().int().nonnegative().max(300).default(0),
  turn: z.number().int().nonnegative().max(10000),
  fingerprint: z.string().length(16),
  chars: z.number().int().nonnegative(),
  selectable: z.boolean().default(true),
  visuals: z.array(visualClueSchema).max(6).optional(),
  resource: resourceDescriptorSchema.optional(),
});
export type SourceItem = z.infer<typeof sourceItemSchema>;

export const publicSourceSchema = z.strictObject({ title: z.string().max(200), url: z.string().max(500), ref: refId });

export type PublicSource = z.infer<typeof publicSourceSchema>;

export const sourceSetSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{2,40}$/),
  sessionId: z.string().max(128),
  anchorMessageId: z.string().max(128).nullable(),
  scope: z.enum(exportScopeKinds),
  fingerprint: z.string().length(32),
  items: z.array(sourceItemSchema).max(300),
  totalChars: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
  note: z.string().max(200).optional(),
  publicSources: z.array(publicSourceSchema).max(300).default([]),
});
export type SourceSet = z.infer<typeof sourceSetSchema>;

export const proposalPointSchema = z.strictObject({
  id: z.string().regex(/^[a-z]\d{1,2}$/),
  title: z.string().trim().min(1).max(60),
  refs: z.array(refId).min(1).max(8),
  suggested: z.boolean(),
  note: z.string().max(120).optional(),
});
export type ProposalPoint = z.infer<typeof proposalPointSchema>;

export const cautionSchema = z.strictObject({
  kind: z.enum(['conflict', 'sensitive', 'unverified']),
  text: z.string().trim().min(1).max(120),
  refs: z.array(refId).max(4).optional(),
});
export const proposalDataSchema = z.strictObject({
  audience: z.string().trim().max(80),
  question: z.string().trim().max(120),
  points: z.array(proposalPointSchema).min(1).max(8),
  direction: z.string().trim().min(1).max(300),
  mode: exportModeSchema.optional(),
  cautions: z.array(cautionSchema).max(4).optional(),
});
export type ProposalData = z.infer<typeof proposalDataSchema>;

export const proposalSchema = z.strictObject({
  version: z.number().int().positive(),
  data: proposalDataSchema,
  origin: z.enum(['tool', 'button']),
  updatedAt: z.number().int(),
});
export type Proposal = z.infer<typeof proposalSchema>;

export const selectionPointSchema = z.strictObject({
  id: z.string().regex(/^[a-z]\d{1,2}$/),
  title: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  refs: z.array(refId).max(8),
  note: z.string().max(160).optional(),
});
export type SelectionPoint = z.infer<typeof selectionPointSchema>;
export const selectionSchema = z.strictObject({
  audience: z.string().trim().max(80),
  question: z.string().trim().max(120),
  direction: z.string().trim().max(300),
  instruction: z.string().trim().max(400).default(''),
  mode: exportModeSchema.optional(),
  points: z.array(selectionPointSchema).min(1).max(8),
});
export type ExportSelection = z.infer<typeof selectionSchema>;

export const briefMaterialSchema = z.strictObject({
  ref: refId,
  kind: z.enum(['text', 'image', 'link']),
  role: z.enum(['提问', '回答', '图片', '来源']),
  title: z.string().max(120),
  text: z.string().max(12000).optional(),
  imageId: z.string().max(80).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  url: z.string().max(500).optional(),
});
export type BriefMaterial = z.infer<typeof briefMaterialSchema>;

export const approvedBriefSchema = z.strictObject({
  exportId: z.string().regex(/^[\w-]{1,128}$/),
  anchorMessageId: z.string().max(128).nullable(),
  audience: z.string().max(80),
  question: z.string().max(120),
  direction: z.string().max(300),
  instruction: z.string().max(400),
  mode: exportModeSchema.optional(),
  points: z
    .array(
      z.strictObject({
        id: z.string().max(16),
        title: z.string().max(80),
        materials: z.array(briefMaterialSchema).min(1).max(8),
      })
    )
    .min(1)
    .max(8),
  cautions: z.array(cautionSchema).max(4).optional(),
  publicSources: z.array(publicSourceSchema).max(64).default([]),
  totalChars: z.number().int().nonnegative(),
});
export type ApprovedBrief = z.infer<typeof approvedBriefSchema>;

export const exportStateSchema = z.enum([
  'draft',
  'awaiting_selection',
  'designing',
  'preparing_assets',
  'ready_to_preview',
  'ready',
  'failed',
  'cancelled',
  'stale',
]);
export type ExportState = z.infer<typeof exportStateSchema>;

export const exportErrorSchema = z.strictObject({
  code: z.string().max(48),
  message: z.string().max(400),
  sceneId: z.string().max(40).optional(),
  nodeId: z.string().max(40).optional(),
  ref: refId.optional(),
  pointIds: z.array(z.string().max(16)).max(8).optional(),
  retryable: z.boolean().optional(),
  failedStage: z.string().max(32).optional(),
  details: z.array(z.string().max(300)).max(12).optional(),
});
export type ExportError = z.infer<typeof exportErrorSchema>;

export const layoutChecksSchema = z.strictObject({
  overflow: z.boolean(),
  brokenImages: z.number().int().nonnegative(),
  smallControls: z.number().int().nonnegative(),
  overflowNodes: z.array(z.string().max(40)).max(12).default([]),
  contrast: z.array(z.string().max(60)).max(8).default([]),
  viewport: z.strictObject({ width: z.number().int().nonnegative(), height: z.number().int().nonnegative() }),
  overlaps: z.number().int().nonnegative().optional(),
  longTitles: z.number().int().nonnegative().optional(),
  inactiveControls: z.number().int().nonnegative().optional(),
});
export type LayoutChecks = z.infer<typeof layoutChecksSchema>;

export const exportStatsSchema = z.strictObject({
  modelCalls: z.number().int().nonnegative(),
  designMs: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
  imageCount: z.number().int().nonnegative().optional(),
  failedStage: z.string().max(32).optional(),
  checks: layoutChecksSchema.optional(),
});
export type ExportStats = z.infer<typeof exportStatsSchema>;

export const exportVersionMetaSchema = z.strictObject({
  version: z.number().int().positive(),
  kind: z.enum(['design', 'patch', 'revise']),
  note: z.string().max(200).optional(),
  sceneIds: z.array(z.string().max(40)).max(12).optional(),
  hiddenScenes: z.array(z.string().max(40)).max(12).optional(),
  basedOn: z.number().int().positive().optional(),
  createdAt: z.number().int(),
  bytes: z.number().int().nonnegative().optional(),
  checks: layoutChecksSchema.optional(),
});
export type ExportVersionMeta = z.infer<typeof exportVersionMetaSchema>;

export const assetManifestSchema = z.strictObject({
  assetId: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  ref: refId,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mime: z.enum(['image/jpeg', 'image/webp', 'image/png']),
  bytes: z.number().int().positive(),
  hash: z.string().length(16),
});
export type AssetManifest = z.infer<typeof assetManifestSchema>;

export const exportCardSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,128}$/),
  sessionId: z.string().max(128),
  anchorMessageId: z.string().max(128).nullable(),
  state: exportStateSchema,
  origin: z.enum(['tool', 'button']),
  proposalVersion: z.number().int().positive(),
  title: z.string().max(120),
  audience: z.string().max(80).optional(),
  direction: z.string().max(300).optional(),
  question: z.string().max(120).optional(),
  mode: exportModeSchema.optional(),
  prompt: z.string().max(120).optional(),
  subtitles: z.array(z.string().max(80)).max(8).optional(),
  pointVisuals: z.array(z.array(visualClueSchema).max(6)).max(8).optional(),
  pointTitles: z.array(z.string().max(60)).max(8).optional(),
  preferred: z.array(z.number().int().min(0).max(7)).max(8).optional(),
  pending: z.boolean().optional(),
  stage: z.enum(['proposal', 'designing', 'preparing_assets', 'validating', 'delivering']).optional(),
  notes: z.array(z.string().max(160)).max(4).optional(),
  sources: z
    .array(z.strictObject({ id: z.string().max(16), name: z.string().max(120) }))
    .max(8)
    .optional(),
  points: z.number().int().nonnegative(),
  enabled: z.number().int().nonnegative(),
  currentVersion: z.number().int().positive().nullable(),
  updatedAt: z.number().int(),
});
export type ExportCard = z.infer<typeof exportCardSchema>;

export const exportSummarySchema = exportCardSchema.extend({
  error: exportErrorSchema.optional(),
});
export type ExportSummary = z.infer<typeof exportSummarySchema>;

export const exportRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  anchorMessageId: z.string().nullable(),
  state: exportStateSchema,
  stage: z.enum(['proposal', 'designing', 'preparing_assets', 'validating', 'delivering']).optional(),
  origin: z.enum(['tool', 'button']),
  chat: choice.optional(),
  toolRunId: z.string().max(128).optional(),
  toolCallId: z.string().max(128).optional(),
  sourceSetId: z.string().max(40),
  sourceScope: z.enum(exportScopeKinds).optional(),
  sourceSnapshot: sourceSetSchema.optional(),
  originalScope: exportScopeSchema.optional(),
  requestKeys: z.array(z.uuid()).optional(),
  approvedVersions: z.record(z.string(), approvedBriefSchema).optional(),
  pendingBrief: approvedBriefSchema.optional(),
  sourceFingerprint: z.string().regex(/^(?:[a-f0-9]{16}|[a-f0-9]{32})$/),
  sourceRefs: z.array(refId).max(300).default([]),
  lockedRefs: z.array(refId).max(300).default([]),
  proposal: proposalSchema.optional(),
  sources: z.array(
    z.object({
      ref: refId,
      kind: z.string(),
      role: z.string(),
      title: z.string(),
      summary: z.string(),
      preview: z.string().max(1500).optional(),
      imageSrc: z.string().max(120).optional(),
      selectable: z.boolean(),
      fingerprint: z.string().length(16),
      visuals: z.array(visualClueSchema).max(6).optional(),
      resource: resourceDescriptorSchema.optional(),
    })
  ),
  sourceTotal: z.number().int().nonnegative(),
  sourceNote: z.string().optional(),
  selection: selectionSchema.optional(),
  brief: approvedBriefSchema.optional(),
  versions: z.array(exportVersionMetaSchema),
  currentVersion: z.number().int().positive().nullable(),
  specs: z.record(z.string(), pageSpecSchema),
  assets: z.record(z.string(), z.array(assetManifestSchema)),
  job: z
    .object({
      id: z.string(),
      kind: z.enum(['design', 'revise']),
      baseVersion: z.number().int().positive().nullable(),
      sceneIds: z.array(z.string()).optional(),
      instruction: z.string().optional(),
    })
    .optional(),
  error: exportErrorSchema.optional(),
  warning: z.string().max(200).optional(),
  exported: z.boolean().optional(),
  stats: exportStatsSchema.optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ExportRecord = z.infer<typeof exportRecordSchema>;

// ---- 请求 ----
export const prepareRequest = z.strictObject({
  sessionId: z.string().regex(/^[\w-]{1,128}$/),
  chat: choice,
  scope: exportScopeSchema,
  audience: z.string().trim().max(80).optional(),
  instruction: z.string().trim().max(300).optional(),
  mode: exportModeSchema.optional(),
});
export type PrepareRequest = z.infer<typeof prepareRequest>;

export const confirmRequest = z.strictObject({
  proposalVersion: z.number().int().positive(),
  idempotencyKey: z.uuid(),
  chat: choice,
  selection: selectionSchema,
});
export type ConfirmRequest = z.infer<typeof confirmRequest>;

export const patchRequest = z.strictObject({
  baseVersion: z.number().int().positive(),
  idempotencyKey: z.uuid(),
  patch: z.strictObject({
    title: z.string().trim().min(1).max(60).optional(),
    summary: z.string().trim().max(200).optional(),
    signature: z.string().trim().max(60).optional(),
    motion: z.enum(['full', 'subtle']).optional(),
    visual: z
      .strictObject({
        node: storyId,
        view: visualViewSchema.optional(),
        column: z.string().max(40).optional(),
        clearColumn: z.boolean().optional(),
      })
      .optional(),
    sceneOrder: z.array(z.string().max(40)).max(12).optional(),
    removeScenes: z.array(z.string().max(40)).max(12).optional(),
    removeContent: z.array(z.string().max(40)).max(40).optional(),
    removeVisual: z.array(storyId).max(12).optional(),
    asset: z
      .strictObject({
        assetId: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
        ref: refId.optional(),
        focus: z.tuple([z.number().min(0).max(100), z.number().min(0).max(100)]).optional(),
        crop: z
          .tuple([
            z.number().min(0).max(100),
            z.number().min(0).max(100),
            z.number().min(1).max(100),
            z.number().min(1).max(100),
          ])
          .optional(),
        clearCrop: z.boolean().optional(),
      })
      .optional(),
  }),
});
export type PatchRequest = z.infer<typeof patchRequest>;

export const reviseRequest = z.strictObject({
  baseVersion: z.number().int().positive(),
  idempotencyKey: z.uuid(),
  chat: choice,
  instruction: z.string().trim().min(2).max(400),
  sceneIds: z.array(z.string().max(40)).min(1).max(4),
  lockRest: z.boolean().default(true),
});
export type ReviseRequest = z.infer<typeof reviseRequest>;

export const reproposeRequest = z.strictObject({
  chat: choice,
  refs: z.array(refId).min(1).max(64),
  expectedVersion: z.number().int().positive(),
  audience: z.string().trim().max(80).optional(),
  instruction: z.string().trim().max(300).optional(),
  mode: exportModeSchema.optional(),
});
export type ReproposeRequest = z.infer<typeof reproposeRequest>;

export const restoreRequest = z.strictObject({
  baseVersion: z.number().int().positive(),
  version: z.number().int().positive(),
});
export type RestoreRequest = z.infer<typeof restoreRequest>;

export const compiledRequest = z.strictObject({
  version: z.number().int().positive(),
  bytes: z
    .number()
    .int()
    .positive()
    .max(200 * 1024 * 1024),
  imageCount: z.number().int().nonnegative().max(200),
  checks: layoutChecksSchema,
});
export type CompiledRequest = z.infer<typeof compiledRequest>;

// ---- 对话工具 export_html 的小协议 ----
export const inspectInputSchema = z.strictObject({
  action: z.literal('inspect'),
  cursor: z.string().max(40).optional(),
  refs: z.array(refId).max(6).optional(),
});
export const proposePointInput = z.strictObject({
  title: z.string().trim().min(1).max(60),
  refs: z.array(refId).min(1).max(8),
  suggested: z.boolean(),
  note: z.string().max(120).optional(),
});
export const proposeInputSchema = z.strictObject({
  action: z.literal('propose'),
  sourceSet: z
    .string()
    .regex(/^[\w-]{2,40}$/)
    .optional(),
  audience: z.string().trim().max(80).default(''),
  question: z.string().trim().max(120).default(''),
  points: z.array(proposePointInput).min(1).max(8),
  direction: z.string().trim().min(1).max(300),
  mode: exportModeSchema.optional(),
  cautions: z.array(cautionSchema).max(4).optional(),
});
export const reviseInputSchema = z.strictObject({
  action: z.literal('revise'),
  exportId: z.string().regex(/^[\w-]{1,128}$/),
  expectedVersion: z.number().int().positive(),
  sourceSet: z
    .string()
    .regex(/^[\w-]{2,40}$/)
    .optional(),
  audience: z.string().trim().max(80).optional(),
  question: z.string().trim().max(120).optional(),
  points: z.array(proposePointInput).min(1).max(8).optional(),
  direction: z.string().trim().min(1).max(300).optional(),
  mode: exportModeSchema.optional(),
  cautions: z.array(cautionSchema).max(4).optional(),
});
// 工具提供方要求根节点是 object；执行时再按 action 严格校验必填项。
export const exportToolSchema = z.strictObject({
  ...inspectInputSchema.shape,
  ...reviseInputSchema.partial().shape,
  action: z.enum(['inspect', 'propose', 'revise']),
});
export const exportHtmlInputSchema = z.discriminatedUnion('action', [
  inspectInputSchema,
  proposeInputSchema,
  reviseInputSchema,
]);
export type ExportHtmlInput = z.infer<typeof exportHtmlInputSchema>;

// 模型设计输出：完整 PageSpec（只在独立设计请求中使用，不进入对话工具 schema）
export const designOutputSchema = z.strictObject({
  page: pageSpecSchema,
  explain: z.string().max(400).optional(),
});
export type DesignOutput = z.infer<typeof designOutputSchema>;

export const reviseOutputSchema = pageSpecSchema
  .pick({ scenes: true, interactions: true, content: true, assets: true, coverage: true })
  .partial()
  .extend({ explain: z.string().max(400).optional() });
export type ReviseOutput = z.infer<typeof reviseOutputSchema>;
