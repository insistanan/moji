/**
 * 协议族、思考等级、模型选择、健康检查与对前端公开的模型配置。
 * 路由与配置校验在运行时读取 PROTOCOL_FAMILIES 与 THINKING_LEVEL_OPTIONS，必须按值导出。
 */
/** 受支持的协议族列表，全项目唯一来源：注册表、模型配置 schema、健康检查与前端类型均由此派生。 */
export const PROTOCOL_FAMILIES = ['messages', 'chat', 'responses', 'gemini'] as const;

/** 模型协议族标识，决定使用哪个适配器与哪套 Base URL 规范化规则（对应 model/adapters/）。 */
export type ProtocolFamily = (typeof PROTOCOL_FAMILIES)[number];

/** 思考强度的可选值，与 reasoningEffort 对应。 */
export const THINKING_LEVEL_OPTIONS = ['off', 'low', 'medium', 'high'] as const;
export type ThinkingLevelOption = (typeof THINKING_LEVEL_OPTIONS)[number];

/** /api/health 中单个协议的配置状态；不推导或选择默认模型。 */
export interface ProtocolHealthEntry {
  configured: boolean;
  baseURL?: string | null;
}

/** /api/health 的响应结构（由 server/model-routes.ts 生成，前端通过 types/console.ts 引用）。 */
export interface HealthInfo {
  ok: boolean;
  protocols: Record<ProtocolFamily, ProtocolHealthEntry>;
  storage: string;
  modelsFile?: string;
}

/** 客户端或宿主选择模型的参数。宿主可直接传入 protocol/model/apiKey/baseUrl 等直传参数；modelKey 仅供测试配置目录使用。 */
export interface ModelSelection {
  modelKey?: string;
  protocol?: ProtocolFamily;
  model?: string;
  reasoningEffort?: ThinkingLevelOption;
  /** 宿主直传配置（底座不管理模型时直接透传）；绝不写入持久事件或公开快照。 */
  apiKey?: string;
  baseUrl?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 默认允许图片输入。 */
  imageInput?: boolean;
  autoCompactThreshold?: number;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
}

/** 对前端公开的协议配置（上游接口地址与凭证状态）。apiKeyEnv 只是环境变量名，configured 表示是否已有可用凭证，不包含密钥本身。 */
export interface PublicProtocolConfig {
  label: string;
  endpointHint: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  configured: boolean;
}

/** 对前端公开的模型条目。key 即 ModelSelection.modelKey，modelId 为上游的模型名。 */
export interface PublicModelCatalogEntry {
  key: string;
  name: string;
  modelId: string;
  protocol: ProtocolFamily;
  thinkingLevels: ThinkingLevelOption[];
  defaultThinkingLevel: ThinkingLevelOption;
  baseUrl?: string;
  apiKeyEnv?: string;
  configured: boolean;
  /** 模型上下文窗口总容量（token），用于自动压缩触发与预算推导。 */
  contextWindow?: number;
  /** 自动压缩触发阈值比例（0.1 - 0.99，默认 0.85）。 */
  autoCompactThreshold?: number;
  /** 模型的单次输出容量，与上下文窗口和压缩预留分开。 */
  maxOutputTokens?: number;
  /** 默认允许图片输入。 */
  imageInput?: boolean;
  /** 首段有效输出与流式空闲超时；0 关闭对应超时。 */
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  /** 可选：该条目遇到可降级故障时切换的默认备用模型目录 key。 */
  fallbackModelKey?: string;
}

/** 对前端公开的模型配置整体（已脱敏，由 ModelsStore.toPublicConfig 生成）。 */
export interface PublicModelsConfig {
  filePath: string;
  protocols: Record<ProtocolFamily, PublicProtocolConfig>;
  models: PublicModelCatalogEntry[];
}

/** 凭证为只写字段；更新时 null 清除文件值，省略保留。 */
export interface CreateModelRequest {
  key?: string;
  name: string;
  modelId: string;
  protocol: ProtocolFamily;
  thinkingLevels?: ThinkingLevelOption[];
  defaultThinkingLevel?: ThinkingLevelOption;
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  apiKey?: string | null;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  imageInput?: boolean | null;
  autoCompactThreshold?: number | null;
  firstTokenTimeoutMs?: number | null;
  streamIdleTimeoutMs?: number | null;
  fallbackModelKey?: string | null;
}
export type UpdateModelRequest = Partial<Omit<CreateModelRequest, 'key'>>;
export interface UpdateProtocolRequest {
  label?: string;
  endpointHint?: string;
  baseUrl?: string | null;
  apiKeyEnv?: string | null;
  apiKey?: string | null;
}
export interface ModelConfigMutation {
  entry: PublicModelCatalogEntry;
  config: PublicModelsConfig;
}
