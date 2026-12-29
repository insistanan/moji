/**
 * 底座模型配置管理入口：空目录、显式选模、配置校验、原子持久化与公开脱敏视图。
 * 文件解析/校验/读写归 storage/json/models-file.ts；凭证与环境变量只经 resolveCredentials 读取。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  PROTOCOL_FAMILIES,
  THINKING_LEVEL_OPTIONS,
  type CreateModelRequest,
  type UpdateModelRequest,
  type UpdateProtocolRequest,
  type ProtocolFamily,
  type PublicModelsConfig,
  type PublicProtocolConfig,
} from '#agent/protocol/types.ts';
import { normalizeProtocolBaseURL } from './url-utils.ts';
import {
  isSupportedProtocol,
  loadModelsConfigFile,
  mergePatch,
  ModelCatalogEntrySchema,
  ModelConfigError,
  ProtocolConfigSchema,
  redactUrlCredentials,
  rejectDefault,
  saveModelsConfigFile,
  validateConfig,
  type ModelCatalogEntry,
  type ModelsConfigFile,
} from '#agent/storage/json/models-file.ts';

export { THINKING_LEVEL_OPTIONS };
export type {
  PublicModelCatalogEntry,
  PublicModelsConfig,
  PublicProtocolConfig,
  ThinkingLevelOption,
} from '#agent/protocol/types.ts';
export {
  ModelConfigError,
  ModelCatalogEntrySchema,
  ModelsConfigFileSchema,
  DEFAULT_MODELS_CONFIG,
} from '#agent/storage/json/models-file.ts';
export type { ModelCatalogEntry, ModelsConfigFile, ProtocolConfig } from '#agent/storage/json/models-file.ts';

const { key, ...modelFields } = ModelCatalogEntrySchema.shape;
// null 表示清除可选配置；标量约束直接复用文件 schema，合并后再检查跨字段约束。
const updateSchema = z
  .strictObject({
    ...modelFields,
    baseUrl: modelFields.baseUrl.unwrap().nullable(),
    apiKeyEnv: modelFields.apiKeyEnv.unwrap().nullable(),
    apiKey: modelFields.apiKey.unwrap().nullable(),
    contextWindow: modelFields.contextWindow.unwrap().nullable(),
    maxOutputTokens: modelFields.maxOutputTokens.unwrap().nullable(),
    imageInput: modelFields.imageInput.unwrap().nullable(),
    firstTokenTimeoutMs: modelFields.firstTokenTimeoutMs.unwrap().nullable(),
    streamIdleTimeoutMs: modelFields.streamIdleTimeoutMs.unwrap().nullable(),
    autoCompactThreshold: modelFields.autoCompactThreshold.unwrap().nullable(),
    fallbackModelKey: modelFields.fallbackModelKey.unwrap().nullable(),
  })
  .partial();
const createSchema = updateSchema.extend({
  key: key.optional(),
  name: modelFields.name,
  modelId: modelFields.modelId,
  protocol: modelFields.protocol,
});
const protocolFields = ProtocolConfigSchema.shape;
const protocolUpdateSchema = z
  .strictObject({
    ...protocolFields,
    baseUrl: protocolFields.baseUrl.unwrap().nullable(),
    apiKeyEnv: protocolFields.apiKeyEnv.unwrap().nullable(),
    apiKey: protocolFields.apiKey.unwrap().nullable(),
  })
  .partial();

export class ModelsStore {
  readonly filePath: string;
  constructor(filePath = './config/models.json') {
    this.filePath = filePath;
  }

  ensureExists(): ModelsConfigFile {
    return loadModelsConfigFile(this.filePath);
  }

  read(): ModelsConfigFile {
    return loadModelsConfigFile(this.filePath);
  }

  write(config: ModelsConfigFile): ModelsConfigFile {
    return saveModelsConfigFile(this.filePath, config);
  }

  toPublicConfig(config = this.read()): PublicModelsConfig {
    const protocols = {} as Record<ProtocolFamily, PublicProtocolConfig>;
    for (const proto of PROTOCOL_FAMILIES) {
      const p = config.protocols[proto];
      const creds = this.resolveCredentials(proto, undefined, config);
      protocols[proto] = {
        label: p.label,
        endpointHint: p.endpointHint,
        baseUrl: creds.baseURL ? redactUrlCredentials(creds.baseURL) : undefined,
        apiKeyEnv: p.apiKeyEnv,
        configured: Boolean(creds.apiKey),
      };
    }
    return {
      filePath: this.filePath,
      protocols,
      models: config.models.map((entry) => this.toPublicEntry(entry, config)),
    };
  }

  /** 公开视图去掉明文密钥，并把地址里的账号密码抹掉。 */
  private toPublicEntry(entry: ModelCatalogEntry, config: ModelsConfigFile) {
    const { apiKey: _secret, baseUrl, ...data } = entry;
    return {
      ...data,
      ...(baseUrl ? { baseUrl: redactUrlCredentials(baseUrl) } : {}),
      configured: Boolean(this.resolveCredentials(entry.protocol, entry.key, config).apiKey),
    };
  }

  getModel(key: string, config = this.read()): ModelCatalogEntry | undefined {
    if (!key?.trim()) {
      throw new ModelConfigError('MODEL_REQUIRED', '必须明确指定模型 key');
    }
    return config.models.find((entry) => entry.key === key);
  }

  /** 保留进程内管理入口名称，新增与更新使用同一套严格校验和持久化。 */
  upsertModel(
    input: CreateModelRequest | UpdateModelRequest,
    existingKey?: string
  ): { config: ModelsConfigFile; entry: ModelCatalogEntry } {
    rejectDefault(input);
    const created = existingKey === undefined ? validateConfig(createSchema, input) : undefined;
    const patch = created ?? validateConfig(updateSchema, input);
    const config = this.read();
    const previous = existingKey === undefined ? undefined : this.getModel(existingKey, config);
    if (existingKey !== undefined && !previous) {
      throw new ModelConfigError('MODEL_NOT_FOUND', '模型条目不存在', 404);
    }

    const key = previous?.key ?? created?.key ?? randomUUID();
    if (key === 'default') {
      throw new ModelConfigError('INVALID_MODEL_KEY', 'default 是旧接口的保留名称');
    }
    if (!previous && config.models.some((entry) => entry.key === key)) {
      throw new ModelConfigError('MODEL_EXISTS', '模型 key 已存在', 409);
    }

    const entry = this.buildEntry(previous, key, patch);
    if (previous) {
      config.models[config.models.findIndex((item) => item.key === key)] = entry;
    } else {
      config.models.push(entry);
    }
    return { config: this.write(config), entry };
  }

  /** 新增条目补上默认的思考配置，再与本次输入合并并校验。 */
  private buildEntry(
    previous: ModelCatalogEntry | undefined,
    key: string,
    patch: Record<string, unknown>
  ): ModelCatalogEntry {
    const base = previous ?? { key, thinkingLevels: ['off'], defaultThinkingLevel: 'off' };
    return validateConfig(ModelCatalogEntrySchema, mergePatch(base, patch));
  }

  deleteModel(key: string): ModelsConfigFile {
    const config = this.read();
    if (!this.getModel(key, config)) {
      throw new ModelConfigError('MODEL_NOT_FOUND', '模型条目不存在', 404);
    }
    config.models = config.models.filter((entry) => entry.key !== key);
    return this.write(config);
  }

  updateProtocol(protocol: ProtocolFamily, input: UpdateProtocolRequest): PublicModelsConfig {
    if (!isSupportedProtocol(protocol)) {
      throw new ModelConfigError('INVALID_PROTOCOL', '不支持的模型协议');
    }
    rejectDefault(input);
    const patch = validateConfig(protocolUpdateSchema, input);
    const config = this.read();
    config.protocols[protocol] = validateConfig(ProtocolConfigSchema, mergePatch(config.protocols[protocol], patch));
    return this.toPublicConfig(this.write(config));
  }

  /**
   * 解析某协议（可选：某模型条目）的最终 apiKey 与规范化后的 baseURL。
   * 是模型配置侧读取密钥与环境变量的入口。modelKey 缺省时只看协议级配置。
   *
   * 优先级：
   * - apiKey：条目 apiKey > 条目 apiKeyEnv 指向的环境变量 > 协议 apiKey > 协议 apiKeyEnv 指向的环境变量 > 协议族兜底环境变量。
   * - baseURL：条目 baseUrl > 协议 baseUrl > 协议族兜底环境变量；随后经 normalizeProtocolBaseURL() 规范化。
   *
   * 返回值包含明文密钥，只能用于构造适配器，不能直接返回前端（前端应使用 toPublicConfig()）。
   */
  resolveCredentials(
    protocol: ProtocolFamily,
    modelKey?: string,
    config = this.read()
  ): { apiKey?: string; baseURL?: string } {
    const protoCfg = config.protocols[protocol];
    const modelCfg = modelKey ? config.models.find((m) => m.key === modelKey) : undefined;

    // 条目配置优先于协议配置，最后才用环境变量兜底。
    const apiKey =
      modelCfg?.apiKey ||
      this.envValue(modelCfg?.apiKeyEnv) ||
      protoCfg.apiKey ||
      this.envValue(protoCfg.apiKeyEnv) ||
      this.fallbackEnvKey(protocol);
    const rawUrl = modelCfg?.baseUrl || protoCfg.baseUrl || this.fallbackEnvUrl(protocol);

    return { apiKey, baseURL: normalizeProtocolBaseURL(protocol, rawUrl) };
  }

  /** 环境变量名缺省或对应变量未设置时返回 undefined。 */
  private envValue(name?: string | null): string | undefined {
    return name ? process.env[name] : undefined;
  }

  /** 各协议族的兜底密钥环境变量：先读协议专用变量，再读通用的 api_key。 */
  private fallbackEnvKey(protocol: ProtocolFamily): string | undefined {
    switch (protocol) {
      case 'messages':
        return process.env.ANTHROPIC_API_KEY || process.env.api_key;
      case 'chat':
      case 'responses':
        return process.env.OPENAI_API_KEY || process.env.api_key;
      case 'gemini':
        return (
          process.env.api_key ||
          process.env.GEMINI_PROXY_API_KEY ||
          process.env.OPENAI_API_KEY ||
          process.env.ANTHROPIC_API_KEY
        );
    }
  }

  /** 各协议族的兜底 Base URL 环境变量，之后回退到通用变量 api_url。 */
  private fallbackEnvUrl(protocol: ProtocolFamily): string | undefined {
    switch (protocol) {
      case 'messages':
        return process.env.ANTHROPIC_BASE_URL || process.env.api_url;
      case 'chat':
      case 'responses':
        return process.env.OPENAI_BASE_URL || process.env.api_url;
      case 'gemini':
        return process.env.GEMINI_BASE_URL || process.env.api_url;
    }
  }
}
