/**
 * 模型配置文件（config/models.json）的 schema 定义、解析校验与原子读写。
 * ModelsStore 作为进程内管理入口复用本模块；凭证与环境变量解析仍留在 ModelsStore.resolveCredentials。
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { PROTOCOL_FAMILIES, THINKING_LEVEL_OPTIONS, type ProtocolFamily } from '#agent/protocol/types.ts';
import { writeJsonConfig } from './write-config.ts';
import { LEGACY_PROTOCOL_NAMES, upgradeStoredSelection } from '../protocol-upgrade.ts';

export class ModelConfigError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'ModelConfigError';
  }
}

const text = z.string().trim().min(1);
const secret = z.string().refine((value) => value.trim().length > 0, '密钥不能为空');
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const url = z.url({ protocol: /^https?$/ });

export const ProtocolConfigSchema = z.strictObject({
  label: text,
  endpointHint: text,
  baseUrl: url.optional(),
  apiKeyEnv: envName.optional(),
  apiKey: secret.optional(),
});
export const ModelCatalogEntrySchema = z
  .strictObject({
    key: text,
    name: text,
    modelId: text,
    protocol: z.enum(PROTOCOL_FAMILIES),
    thinkingLevels: z.array(z.enum(THINKING_LEVEL_OPTIONS)).min(1),
    defaultThinkingLevel: z.enum(THINKING_LEVEL_OPTIONS),
    baseUrl: url.optional(),
    apiKeyEnv: envName.optional(),
    apiKey: secret.optional(),
    contextWindow: z.number().int().safe().positive().optional(),
    maxOutputTokens: z.number().int().safe().positive().optional(),
    imageInput: z.boolean().optional(),
    firstTokenTimeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
    streamIdleTimeoutMs: z.number().int().min(0).max(2_147_483_647).optional(),
    autoCompactThreshold: z.number().min(0.1).max(0.99).optional(),
    fallbackModelKey: text.optional(),
  })
  .refine((entry) => entry.thinkingLevels.includes(entry.defaultThinkingLevel), '默认思考等级必须属于 thinkingLevels');
/** 只兼容读取旧默认字段；解析后移除，显式保存写入新格式。 */
export const ModelsConfigFileSchema = z
  .strictObject({
    defaultModelKey: text.optional(),
    protocols: z.strictObject({
      messages: ProtocolConfigSchema,
      chat: ProtocolConfigSchema,
      responses: ProtocolConfigSchema,
      gemini: ProtocolConfigSchema,
    }),
    models: z.array(ModelCatalogEntrySchema),
  })
  .refine((config) => new Set(config.models.map((model) => model.key)).size === config.models.length, '模型 key 重复')
  .transform(({ defaultModelKey: _legacy, ...config }) => config);

export type ProtocolConfig = z.infer<typeof ProtocolConfigSchema>;
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;
export type ModelsConfigFile = z.infer<typeof ModelsConfigFileSchema>;

export const DEFAULT_MODELS_CONFIG: ModelsConfigFile = {
  protocols: {
    messages: { label: 'Messages', endpointHint: '/v1/messages' },
    chat: { label: 'Chat', endpointHint: '/v1/chat/completions' },
    responses: { label: 'Responses', endpointHint: '/v1/responses' },
    gemini: { label: 'Gemini 原生', endpointHint: '/v1beta/models' },
  },
  models: [],
};

export function validateConfig<T>(schema: z.ZodType<T>, input: unknown, status = 400): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    // 只报告字段路径，不把只写密钥或完整输入放进错误响应。
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'config'))].join(', ');
    throw new ModelConfigError('INVALID_MODEL_CONFIG', `模型配置无效，请检查字段：${fields}`, status);
  }
  return parsed.data;
}

/** 默认模型不可用时统一报这句话：模型目录、配置文件与内核装配三处都据此拒绝隐式默认。 */
export const DEFAULT_MODEL_UNSUPPORTED_MESSAGE = '不支持默认模型，请在运行请求中明确选择模型';

export function rejectDefault(input: unknown): void {
  if (input && typeof input === 'object' && ('setAsDefault' in input || 'defaultModelKey' in input)) {
    throw new ModelConfigError('DEFAULT_MODEL_UNSUPPORTED', DEFAULT_MODEL_UNSUPPORTED_MESSAGE);
  }
}

export function mergePatch<T extends object>(existing: T, patch: object): T {
  const merged = { ...existing } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key];
    } else if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as T;
}

export function redactUrlCredentials(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (!parsed.username && !parsed.password) {
    return rawUrl;
  }
  parsed.username = '';
  parsed.password = '';
  return parsed.toString();
}

export function loadModelsConfigFile(filePath: string): ModelsConfigFile {
  if (!existsSync(filePath)) {
    return saveModelsConfigFile(filePath, DEFAULT_MODELS_CONFIG);
  }
  const raw = readFileSync(filePath, 'utf8');
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new ModelConfigError('INVALID_MODEL_CONFIG', '模型配置文件不是有效 JSON', 500);
  }
  // 仅磁盘旧配置升级；请求 schema 不接受旧协议标识，读取不回写文件。
  if (input && typeof input === 'object') {
    const config = input as { protocols?: Record<string, unknown>; models?: Array<{ protocol?: string }> };
    if (config.protocols && typeof config.protocols === 'object') {
      for (const [legacy, protocol] of Object.entries(LEGACY_PROTOCOL_NAMES)) {
        if (!(legacy in config.protocols)) {
          continue;
        }
        if (protocol in config.protocols) {
          throw new ModelConfigError('INVALID_MODEL_CONFIG', `协议配置同时包含 ${legacy} 和 ${protocol}`, 500);
        }
        config.protocols[protocol] = config.protocols[legacy];
        delete config.protocols[legacy];
      }
    }
    if (Array.isArray(config.models)) {
      for (const model of config.models) {
        if (model && typeof model === 'object' && typeof model.protocol === 'string') {
          upgradeStoredSelection(model);
        }
      }
    }
  }
  return validateConfig(ModelsConfigFileSchema, input, 500);
}

export function saveModelsConfigFile(filePath: string, config: ModelsConfigFile): ModelsConfigFile {
  const validated = validateConfig(ModelsConfigFileSchema, config);
  writeJsonConfig(filePath, validated);
  return validated;
}

export function isSupportedProtocol(protocol: string): protocol is ProtocolFamily {
  return (PROTOCOL_FAMILIES as readonly string[]).includes(protocol);
}
