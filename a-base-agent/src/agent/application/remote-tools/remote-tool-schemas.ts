import { z } from 'zod';
import { AgentServiceError } from '#agent/application/service/service-error.ts';
import { isValidBlobId } from '#agent/storage/media-codec.ts';

// 初版支持明确的 JSON Schema 子集；拒绝未实现的关键词，避免悄悄丢失约束。
const supportedKeys = new Set([
  '$schema',
  'title',
  'description',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
]);

const schemaTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function checkSchemaKeywords(schema: Record<string, unknown>) {
  for (const key of Object.keys(schema)) {
    if (!supportedKeys.has(key)) {
      throw new Error(`暂不支持 JSON Schema 关键词 ${key}`);
    }
  }
  for (const key of ['title', 'description', 'pattern']) {
    if (schema[key] !== undefined && typeof schema[key] !== 'string') {
      throw new Error(`${key} 必须是字符串`);
    }
  }
  if (schema.type !== undefined && (typeof schema.type !== 'string' || !schemaTypes.has(schema.type))) {
    throw new Error('type 必须是受支持的单一类型');
  }
}

function checkSchemaBounds(schema: Record<string, unknown>) {
  for (const key of ['minItems', 'maxItems', 'minLength', 'maxLength']) {
    if (
      schema[key] !== undefined &&
      (typeof schema[key] !== 'number' || !Number.isSafeInteger(schema[key]) || schema[key] < 0)
    ) {
      throw new Error(`${key} 必须是非负整数`);
    }
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']) {
    if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) {
      throw new Error(`${key} 必须是有限数字`);
    }
  }
  if (schema.multipleOf !== undefined && (schema.multipleOf as number) <= 0) {
    throw new Error('multipleOf 必须大于零');
  }
}

function checkSchemaProperties(schema: Record<string, unknown>) {
  if (schema.properties !== undefined) {
    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      throw new Error('properties 必须是对象');
    }
    Object.values(schema.properties).forEach(checkSchema);
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== 'string')) {
      throw new Error('required 必须是字符串数组');
    }
    // 当前转换器只为显式属性应用 required；拒绝它不能正确表达的约束。
    const properties = schema.properties as Record<string, unknown> | undefined;
    if (schema.required.some((key) => !properties || !Object.hasOwn(properties, key))) {
      throw new Error('required 字段必须在 properties 中声明');
    }
  }
}

function checkConstraintTypes(schema: Record<string, unknown>) {
  if ((schema.minItems !== undefined || schema.maxItems !== undefined) && schema.items === undefined) {
    throw new Error('含数组长度约束时必须声明 items（可用 true 接受任意元素）');
  }
  // 约束型 Schema 省略 type 会被转换器忽略，显式拒绝这种不完整声明。
  for (const [type, keys] of [
    ['object', ['properties', 'required', 'additionalProperties']],
    ['array', ['items', 'minItems', 'maxItems']],
    ['string', ['minLength', 'maxLength', 'pattern']],
    ['number', ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']],
  ] as const) {
    if (
      keys.some((key) => schema[key] !== undefined) &&
      schema.type !== type &&
      !(type === 'number' && schema.type === 'integer')
    ) {
      throw new Error(`${type} 约束必须声明对应的 type`);
    }
  }
}

function checkSchema(value: unknown): void {
  if (typeof value === 'boolean') {
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Schema 必须是对象或布尔值');
  }
  const schema = value as Record<string, unknown>;
  checkSchemaKeywords(schema);
  checkSchemaBounds(schema);
  checkSchemaProperties(schema);
  checkConstraintTypes(schema);
  if (schema.$schema !== undefined && schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') {
    throw new Error('仅支持 JSON Schema draft-2020-12');
  }
  for (const key of ['items', 'additionalProperties']) {
    if (schema[key] !== undefined) {
      checkSchema(schema[key]);
    }
  }
}

export function compileRemoteToolSchema(schema: Record<string, unknown>): z.ZodType {
  try {
    checkSchema(schema);
    if (schema.type !== 'object') {
      throw new Error('工具参数的顶层 type 必须是 object');
    }
    const compiled = z.fromJSONSchema(schema);
    // 同时确认能向模型公开 Schema；转换失败时拒绝整次注册。
    z.toJSONSchema(compiled);
    return compiled;
  } catch (error) {
    throw new AgentServiceError(
      'INVALID_TOOL_SCHEMA',
      `工具参数 Schema 无效：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

const remoteToolDefinitions = z.array(
  z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9_-]+$/),
    description: z.string().min(1),
    inputSchema: z.record(z.string(), z.unknown()),
    readOnly: z.boolean(),
    concurrencySafe: z.boolean().optional(),
    requiresApproval: z.boolean(),
    allowSessionAutoApprove: z.boolean().optional(),
    timeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
    maxTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
    maxOutputChars: z.number().int().positive().optional(),
    category: z.string().min(1).optional(),
    tags: z.array(z.string().min(1)).optional(),
  })
);
export const updateToolHostSchema = z.strictObject({ tools: remoteToolDefinitions });
export const registerToolHostSchema = z.strictObject({
  hostId: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .max(121),
  registrationKey: z.string().regex(/^[a-f0-9]{64}$/, 'registrationKey 必须是 64 位小写十六进制随机密钥'),
  tools: remoteToolDefinitions.min(1),
});

export const remoteCallIdentitySchema = z.strictObject({ runId: z.string().min(1), toolCallId: z.string().min(1) });
const remoteToolOutputSchema = z.strictObject({
  content: z.array(
    z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('text'), text: z.string() }),
      z
        .strictObject({
          type: z.literal('image'),
          displayOnly: z.boolean().optional(),
          mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
          data: z.string().min(1).optional(),
          blobId: z.string().refine(isValidBlobId).optional(),
        })
        .refine((part) => Boolean(part.data || part.blobId), '图片必须提供 data 或 blobId'),
    ])
  ),
  isError: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export const remoteToolResultSchema = remoteCallIdentitySchema.extend({ output: remoteToolOutputSchema });
export const remoteToolProgressSchema = remoteCallIdentitySchema.extend({
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
