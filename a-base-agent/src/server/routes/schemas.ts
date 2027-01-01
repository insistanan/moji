/**
 * Agent HTTP 路由共享的请求校验 schema（zod）：请求体、查询分页与事件类型过滤。
 * 只做入参形状校验，不执行业务逻辑；错误由统一错误中间件映射为 400。
 */
import { z } from 'zod';
import {
  AgentServiceError,
  APPROVAL_ACTIONS,
  BACKGROUND_TASK_STATUSES,
  MODEL_CALL_KINDS,
  PROTOCOL_FAMILIES,
  SESSION_APPROVAL_MODES,
  THINKING_LEVEL_OPTIONS,
} from '#agent/transport.ts';

export const approvalDecisionField = z.enum(APPROVAL_ACTIONS).optional();
export const taskStatusField = z.enum(BACKGROUND_TASK_STATUSES).optional();
export const modelCallKindField = z.enum(MODEL_CALL_KINDS).optional();

/** 模型选择参数：支持明确的目录 key、模型 ID 或宿主直传协议、模型和凭证。 */
export const selectionSchema = z.object({
  modelKey: z.string().trim().min(1).optional(),
  protocol: z.enum(PROTOCOL_FAMILIES).optional(),
  model: z.string().trim().min(1).optional(),
  reasoningEffort: z.enum(THINKING_LEVEL_OPTIONS).optional(),
  apiKey: z.string().min(1).optional(),
  baseUrl: z.string().trim().min(1).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().safe().positive().optional(),
  imageInput: z.boolean().optional(),
  autoCompactThreshold: z.number().min(0.1).max(0.99).optional(),
  firstTokenTimeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
  streamIdleTimeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
});

/** 图片附件：允许内联 base64 data 或外部化引用 blobId（至少其一）。 */
const attachmentSchema = z
  .object({
    mimeType: z.string(),
    data: z.string().min(1).optional(),
    blobId: z.string().min(1).optional(),
    displayOnly: z.boolean().optional(),
  })
  .refine((a) => Boolean(a.data || a.blobId), {
    message: 'Attachment must provide data or blobId',
  });

/** 结构化输出 JSON Schema 校验。 */
const outputSchemaSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'outputSchema.name 须为 1~64 位字母、数字、下划线或短横线'),
  schema: z.record(z.string(), z.unknown()).refine((v) => Object.keys(v).length > 0, {
    message: 'outputSchema.schema 不能为空对象',
  }),
  description: z.string().optional(),
  strict: z.boolean().optional(),
});

/** 一条持久参考资料的传输形状；语义与预算由服务层统一校验。 */
const referenceEntrySchema = z.object({
  source: z.string().trim().min(1),
  key: z.string().trim().min(1).optional(),
  text: z.string().min(1),
});

/** 后台追加参考资料：锚点必须属于目标会话的活动分支。 */
export const appendReferencesSchema = z.object({
  anchorMessageId: z.string().trim().min(1),
  runId: z.string().trim().min(1).optional(),
  references: z.array(referenceEntrySchema),
});

/** 运行请求：附件额度由宿主接入层控制，底座只检查资源格式。 */
export const runSchema = selectionSchema.extend({
  input: z.string().optional(),
  context: z.string().optional(),
  references: z.array(referenceEntrySchema).optional(),
  existingUserMessageId: z.string().trim().min(1).optional(),
  attachments: z.array(attachmentSchema).optional(),
  fallbackModel: selectionSchema.optional(),
  outputSchema: outputSchemaSchema.optional(),
});

/** 运行中实时插话请求。 */
export const steerSchema = z.object({
  runId: z.string().min(1).optional(),
  input: z.string().optional(),
  attachments: z.array(attachmentSchema).optional(),
});

const approvalModeEnum = z.enum(SESSION_APPROVAL_MODES).nullable();
export const sessionApprovalModeSchema = z
  .unknown()
  .transform((value) => {
    const parsed = approvalModeEnum.safeParse(value);
    if (!parsed.success) {
      throw new AgentServiceError('INVALID_APPROVAL_MODE', '无效的会话授权档位', 400);
    }
    return parsed.data;
  })
  .optional();

/**
 * 事件与追踪查询共用的分页字段：游标单调递增、单页上限 1000。
 * 两个端点共用同一份定义，避免上限在某一侧被悄悄改宽。
 */
export const cursorPageFields = {
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
};

/** 查询字符串里的布尔值：只接受 'true' / 'false' 字面量并转成 boolean。 */
export const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true');

/** 事件类型过滤：允许单个字符串或重复查询参数。 */
export const eventTypesField = z.union([z.string(), z.array(z.string())]).optional();

/** 把重复查询参数解析出的类型过滤统一成数组；单值等价于只含一项。 */
export function toEventTypes(types: string | string[] | undefined): string[] | undefined {
  return typeof types === 'string' ? [types] : types;
}

/** 会话补丁请求。 */
export const sessionPatchSchema = z.object({
  title: z.string().trim().min(1).optional(),
  systemPrompt: z.string().trim().nullable().optional(),
  autoApprovedTools: z.array(z.string().trim().min(1)).optional(),
  approvalMode: sessionApprovalModeSchema,
});
