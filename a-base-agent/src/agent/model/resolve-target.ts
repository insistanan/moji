/**
 * 模型选择解析：把请求携带的 ModelSelection（模型条目 key、协议、模型 ID、思考强度）
 * 解析为可直接发起调用的 ResolvedModelTarget。
 *
 * 文件配置由 server.ts 或宿主装配层通过解析回调注入内核；
 * 内存目录与文件目录都在发起运行（startRun）与压缩（compact）时解析。
 * 本文件不直接读取密钥，凭证统一经由 ModelsStore.resolveCredentials() 获取。
 */
import {
  PROTOCOL_FAMILIES,
  type ModelSelection,
  type ProtocolFamily,
  type ThinkingLevelOption,
} from '#agent/protocol/types.ts';
import { ModelSelectionError } from '#agent/core/errors.ts';
import type { ModelAdapter, ResolvedModelTarget } from './adapter.ts';
import type { ModelsStore } from './models-store.ts';
import { createModelAdapter } from './registry.ts';

export { ModelSelectionError };

/** 纯内存模型目录条目（供 createAgentKernel 无本地 config/models.json 直接接入使用）。 */
export interface InMemoryModelEntry {
  key: string;
  name?: string;
  protocol: ProtocolFamily;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  /** 可选直接注入自定义 ModelAdapter 实例（跳过基于协议与密钥的工厂创建）。 */
  adapter?: ModelAdapter;
  thinkingLevels?: ThinkingLevelOption[];
  defaultThinkingLevel?: ThinkingLevelOption;
  contextWindow?: number;
  maxOutputTokens?: number;
  imageInput?: boolean;
  autoCompactThreshold?: number;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  /** 可选：该条目遇到可降级故障时切换的默认备用模型。 */
  fallbackModel?: ModelSelection;
}

/** 内存与文件目录共用的条目视图；具体来源可在此基础上携带凭证或适配器。 */
export interface ModelCatalogEntryView {
  key: string;
  name?: string;
  protocol: ProtocolFamily;
  modelId: string;
  thinkingLevels?: ThinkingLevelOption[];
  defaultThinkingLevel?: ThinkingLevelOption;
  contextWindow?: number;
  maxOutputTokens?: number;
  imageInput?: boolean;
  autoCompactThreshold?: number;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  baseUrl?: string;
}

function buildPassthroughTarget(selection: ModelSelection): ResolvedModelTarget | undefined {
  if (selection.modelKey || !selection.protocol || !selection.model?.trim() || !selection.apiKey) {
    return undefined;
  }
  const model = selection.model.trim();
  const baseUrl = selection.baseUrl?.trim() || undefined;
  const adapter = createModelAdapter(selection.protocol, {
    apiKey: selection.apiKey,
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
  return targetFrom(
    adapter,
    model,
    selection.reasoningEffort ?? 'off',
    JSON.stringify([selection.protocol, model, baseUrl]),
    selection
  );
}

/**
 * 宿主直传模型解析器：宿主传什么协议、模型、地址和密钥，底座就直接发往对应适配器。
 * 未传完整凭证/模型时，可选回退到备用解析器（如测试用的 ModelsStore）。
 */
export function createPassthroughModelResolver(
  fallback?: (selection: ModelSelection) => ResolvedModelTarget
): (selection: ModelSelection) => ResolvedModelTarget {
  return (selection: ModelSelection): ResolvedModelTarget => {
    const direct = buildPassthroughTarget(selection);
    if (direct) {
      return direct;
    }
    if (fallback) {
      return fallback(selection);
    }
    if (selection.modelKey) {
      throw new ModelSelectionError(
        'MODEL_CATALOG_UNAVAILABLE',
        '当前宿主没有模型目录，请直传 protocol、model 和 apiKey'
      );
    }
    if (!selection.protocol || !selection.model?.trim()) {
      throw new ModelSelectionError('MODEL_REQUIRED', '宿主必须指定 protocol 和 model');
    }
    throw new ModelSelectionError('MODEL_NOT_CONFIGURED', '宿主未提供 apiKey 且未配置备用模型目录');
  };
}

function resolveCatalogEntry<T extends ModelCatalogEntryView>(selection: ModelSelection, entries: T[]): T | undefined {
  if (!selection.modelKey) {
    return findUniqueModel(entries, selection, (entry) => entry.modelId);
  }
  const requestedEntry = entries.find((entry) => entry.key === selection.modelKey);
  if (!requestedEntry) {
    throw new ModelSelectionError('MODEL_NOT_FOUND', '模型条目不存在');
  }
  if (
    (selection.protocol && selection.protocol !== requestedEntry.protocol) ||
    (selection.model && selection.model !== requestedEntry.modelId)
  ) {
    throw new ModelSelectionError('MODEL_SELECTION_MISMATCH', '模型条目与指定协议或模型 ID 不一致');
  }
  return requestedEntry;
}

function resolveThinkingLevel(selection: ModelSelection, entry?: ModelCatalogEntryView): ThinkingLevelOption {
  const reasoningEffort = selection.reasoningEffort ?? entry?.defaultThinkingLevel ?? 'off';
  if (
    entry &&
    selection.reasoningEffort &&
    reasoningEffort !== 'off' &&
    entry.thinkingLevels &&
    !entry.thinkingLevels.includes(reasoningEffort)
  ) {
    throw new ModelSelectionError(
      'THINKING_LEVEL_NOT_SUPPORTED',
      `模型 ${entry.name ?? entry.key} 不支持思考强度 ${reasoningEffort}`
    );
  }
  return reasoningEffort;
}

/**
 * 内存与文件目录共用的条目选择与参数合并规则：
 * 1. modelKey 精确匹配条目，若同时给出 protocol/model 必须一致。
 * 2. 未指定 modelKey 但给出 model：按 modelId（可附加 protocol 过滤）查找，多匹配报歧义。
 * 3. 思考等级、上下文窗口等参数以显式选择为准，缺失回退条目默认值。
 */
function selectModel<T extends ModelCatalogEntryView>(
  selection: ModelSelection,
  entries: T[]
): { entry: T | undefined; protocol: ProtocolFamily; model: string; reasoningEffort: ThinkingLevelOption } {
  requireConcreteModel(selection);
  const entry = resolveCatalogEntry(selection, entries);
  if (!entry && !selection.protocol) {
    throw new ModelSelectionError('MODEL_NOT_FOUND', '模型 ID 不在目录中，请核对 ID 或明确指定协议');
  }
  const protocol = selection.protocol ?? entry?.protocol;
  const model = selection.model?.trim() || entry?.modelId;
  if (!protocol || !model) {
    throw new ModelSelectionError('MODEL_REQUIRED', '请选择模型，或明确指定协议和模型 ID');
  }
  const reasoningEffort = resolveThinkingLevel(selection, entry);
  return { entry, protocol, model, reasoningEffort };
}

/**
 * 构建纯内存模型解析器（不读写磁盘 config/models.json）。
 * 支持按 modelKey、modelId、protocol 解析，也支持宿主直传与模式切换时的 modelOverride。
 */
export function createMemoryModelResolver(
  entries: InMemoryModelEntry[]
): (selection: ModelSelection) => ResolvedModelTarget {
  validateMemoryCatalog(entries);

  return (selection: ModelSelection): ResolvedModelTarget => {
    const passthrough = buildPassthroughTarget(selection);
    if (passthrough) {
      return passthrough;
    }

    const { entry, protocol, model, reasoningEffort } = selectModel(selection, entries);

    const resolvedBaseUrl = selection.baseUrl?.trim() || entry?.baseUrl;
    const resolvedApiKey = selection.apiKey || entry?.apiKey;
    let adapter: ModelAdapter;
    if (entry?.adapter && entry.adapter.protocol === protocol && !selection.apiKey && !selection.baseUrl) {
      adapter = entry.adapter;
    } else {
      if (!resolvedApiKey) {
        throw new ModelSelectionError('MODEL_NOT_CONFIGURED', '所选内存模型未提供 apiKey 或 adapter');
      }
      adapter = createModelAdapter(protocol, {
        apiKey: resolvedApiKey,
        ...(resolvedBaseUrl ? { baseURL: resolvedBaseUrl } : {}),
      });
    }

    return targetFrom(
      adapter,
      model,
      reasoningEffort,
      // 复用条目自带的适配器时不生成路由标识，摘要缓存按适配器实例区分。
      adapter !== entry?.adapter ? JSON.stringify([protocol, entry?.key, resolvedBaseUrl]) : undefined,
      targetLimits(selection, entry, entry?.fallbackModel)
    );
  };
}

function validateMemoryCatalog(entries: InMemoryModelEntry[]) {
  if (
    new Set(entries.map((entry) => entry.key)).size !== entries.length ||
    entries.some((entry) => !entry.key.trim() || !entry.modelId.trim() || !PROTOCOL_FAMILIES.includes(entry.protocol))
  ) {
    throw new ModelSelectionError('INVALID_MODEL_CONFIG', '内存模型目录存在非法条目或重复 key');
  }
}

/** 组装调用目标。窗口参数只在有值时写入，避免把 undefined 带进结果。 */
function targetFrom(
  adapter: ModelAdapter,
  model: string,
  reasoningEffort: ThinkingLevelOption,
  cacheIdentity: string | undefined,
  limits: Pick<
    ResolvedModelTarget,
    | 'contextWindow'
    | 'maxOutputTokens'
    | 'imageInput'
    | 'autoCompactThreshold'
    | 'firstTokenTimeoutMs'
    | 'streamIdleTimeoutMs'
    | 'fallbackModel'
  >
): ResolvedModelTarget {
  return {
    adapter,
    model,
    reasoningEffort,
    ...(cacheIdentity !== undefined ? { cacheIdentity } : {}),
    ...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
    ...(limits.maxOutputTokens !== undefined ? { maxOutputTokens: limits.maxOutputTokens } : {}),
    ...(limits.imageInput !== undefined ? { imageInput: limits.imageInput } : {}),
    ...(limits.autoCompactThreshold !== undefined ? { autoCompactThreshold: limits.autoCompactThreshold } : {}),
    ...(limits.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: limits.firstTokenTimeoutMs } : {}),
    ...(limits.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: limits.streamIdleTimeoutMs } : {}),
    ...(limits.fallbackModel !== undefined ? { fallbackModel: limits.fallbackModel } : {}),
  };
}

function requireConcreteModel(selection: ModelSelection): void {
  if (!selection.modelKey?.trim() && !selection.model?.trim()) {
    throw new ModelSelectionError('MODEL_REQUIRED', '必须明确指定 modelKey 或模型 ID');
  }
}

function findUniqueModel<T extends { protocol: ProtocolFamily }>(
  entries: T[],
  selection: ModelSelection,
  getModelId: (entry: T) => string
): T | undefined {
  if (!selection.model) {
    return undefined;
  }
  const matches = entries.filter(
    (entry) =>
      getModelId(entry) === selection.model!.trim() && (!selection.protocol || entry.protocol === selection.protocol)
  );
  if (matches.length > 1) {
    throw new ModelSelectionError('MODEL_AMBIGUOUS', '模型 ID 匹配多个条目，请明确指定 modelKey');
  }
  return matches[0];
}

/**
 * 解析模型选择，规则如下：
 * 1. 未指定 modelKey 且同时传入 protocol、model、apiKey 时，按宿主直传参数创建适配器。
 * 2. 指定了 modelKey：条目必须存在；若同时给出 protocol 或 model，必须与条目一致，否则报错。
 * 3. 未指定 modelKey 但给出了 model：在目录中按 model ID（可附加 protocol 过滤）查找条目。
 * 4. 未明确选择模型时报错；模型 ID 匹配多个条目时报告歧义，不隐式选取。
 * 最终的 protocol、model、baseUrl、apiKey 与窗口参数以显式选择为准，缺失时才回退到条目或环境配置。
 *
 * 抛出的 ModelSelectionError 码：MODEL_NOT_FOUND、MODEL_SELECTION_MISMATCH、MODEL_REQUIRED、MODEL_NOT_CONFIGURED、THINKING_LEVEL_NOT_SUPPORTED。
 */
export function resolveModelTarget(store: ModelsStore, selection: ModelSelection): ResolvedModelTarget {
  const passthrough = buildPassthroughTarget(selection);
  if (passthrough) {
    return passthrough;
  }

  const config = store.read();
  const { entry, protocol, model, reasoningEffort } = selectModel(selection, config.models);

  // 凭证优先采用宿主显式传入值，其次按条目 key 解析，最后回退协议级配置。
  const storeCredentials = store.resolveCredentials(protocol, entry?.key, config);
  const credentials = {
    apiKey: selection.apiKey ?? storeCredentials.apiKey,
    baseURL: selection.baseUrl?.trim() || storeCredentials.baseURL,
  };
  if (!credentials.apiKey) {
    throw new ModelSelectionError('MODEL_NOT_CONFIGURED', '所选模型的接口凭证未配置');
  }

  return targetFrom(
    createModelAdapter(protocol, credentials),
    model,
    reasoningEffort,
    JSON.stringify([protocol, entry?.key, credentials.baseURL]),
    targetLimits(selection, entry, entry?.fallbackModelKey ? { modelKey: entry.fallbackModelKey } : undefined)
  );
}

/** 显式选择优先，缺失字段回退目录条目默认值。 */
function targetLimits(
  selection: ModelSelection,
  entry: ModelCatalogEntryView | undefined,
  fallbackModel: ModelSelection | undefined
): Parameters<typeof targetFrom>[4] {
  return {
    contextWindow: selection.contextWindow ?? entry?.contextWindow,
    maxOutputTokens: selection.maxOutputTokens ?? entry?.maxOutputTokens,
    imageInput: selection.imageInput ?? entry?.imageInput,
    autoCompactThreshold: selection.autoCompactThreshold ?? entry?.autoCompactThreshold,
    firstTokenTimeoutMs: selection.firstTokenTimeoutMs ?? entry?.firstTokenTimeoutMs,
    streamIdleTimeoutMs: selection.streamIdleTimeoutMs ?? entry?.streamIdleTimeoutMs,
    fallbackModel,
  };
}
