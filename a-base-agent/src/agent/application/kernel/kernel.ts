import { createTextGenerator } from './generate.ts';
import { createSkillLibrary, type SkillStore } from '../skills/library.ts';
import { existsSync } from 'node:fs';
import { observeHook } from '#agent/core/hook-observer.ts';
/** Agent 内核装配入口：把存储、模型解析、模式、工具、技能和会话服务连接起来；对话循环与 HTTP 接口由各自模块实现。 */
import { AgentService } from '#agent/application/service/agent-service.ts';
import { createSubagentPolicy, toPublicSubagentDefinition } from '#agent/application/subagents/policy.ts';
import { createSpawnSubagentTool } from '#agent/application/subagents/spawn-tool.ts';
import { createToolOutputReadTool } from '#agent/tools/tool-output-read.ts';
import { RemoteToolBroker, type RemoteToolChannel } from '#agent/application/remote-tools/remote-tool-broker.ts';
import {
  type BranchGovernanceState,
  BranchStateReducer,
  CatalogRegistry,
  createGovernanceMetaTools,
  getMetaToolNames,
  evaluateModeToolAccess,
  ModeRegistry,
  stripGovernanceMarkers,
  ToolRouter,
} from '#agent/governance/index.ts';
import type { ResolvedModelTarget } from '#agent/model/adapter.ts';
import { createMemoryModelResolver } from '#agent/model/resolve-target.ts';
import type { AgentServiceHooks, ModelSelection, SkillDefinition, SkillImportAnalysis } from '#agent/protocol/types.ts';
import type { SessionRepository } from '#agent/storage/session-repository.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { MigratingRepository } from '#agent/storage/migrating-repository.ts';
import { FallbackBlobStore } from '#agent/storage/fallback-blob-store.ts';
import type { MigrationStorage } from '#agent/storage/migration-data.ts';
import { DEFAULT_MODEL_UNSUPPORTED_MESSAGE } from '#agent/storage/json/models-file.ts';

import type { AgentKernel, CreateAgentKernelConfig, KernelModelSource } from './kernel-config.ts';
import {
  type KernelCapabilities,
  resolveKernelCapabilities,
  validateKernelCapabilities,
} from './kernel-capabilities.ts';
import { createKernelRuntime } from './kernel-runtime.ts';
import { createContextContributionHook } from './extension-context.ts';
import type { ContextContributor, ExtensionToolAuthorizer } from './extension-contracts.ts';
import { ModeManager } from '#agent/application/modes/mode-manager.ts';
import { normalizeHooks } from '#agent/application/service/run-lifecycle.ts';
import { SessionContext } from '#agent/application/governance/session-context.ts';

export type {
  KernelModelSource,
  AgentKernelGovernanceOptions,
  CreateAgentKernelConfig,
  AgentKernel,
} from './kernel-config.ts';

/** 内核内部引用：仅供测试与内部装配使用，不通过 #agent/index.ts 暴露，避免宿主修改内部可变状态。 */
export interface AgentKernelInternals<TState> {
  readonly repo: SessionRepository<TState>;
  readonly registry: CatalogRegistry<TState>;
  readonly modeRegistry: ModeRegistry;
}

/** 工厂准备好的基础依赖，交给装配函数继续连接。 */
interface KernelDependencies<TState> {
  repo: SessionRepository<TState>;
  ownsRepo: boolean;
  resolveModel: (selection: ModelSelection) => ResolvedModelTarget;
  modeRegistry: ModeRegistry;
  registry: CatalogRegistry<TState>;
  capabilities: KernelCapabilities;
  onAssembled: () => void;
}

/** 创建独立可用的领域无关 Agent 微内核实例（公共受控面）。 */
export function createAgentKernel<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState> & { remoteTools: true }
): Promise<AgentKernel<TState> & { readonly remoteTools: RemoteToolChannel }>;
export function createAgentKernel<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState>
): Promise<AgentKernel<TState>>;
export async function createAgentKernel<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState>
): Promise<AgentKernel<TState>> {
  const kernel = await createAgentKernelWithInternals(config);
  // 显式构造公共返回面：repo/registry/modeRegistry 等内部可变引用不进入公共对象，
  // TypeScript 与 JavaScript 宿主都无法绕过配置互斥、来源检查与目录同步直接修改注册表。
  return {
    service: kernel.service,
    generate: kernel.generate,
    ...(kernel.remoteTools ? { remoteTools: kernel.remoteTools } : {}),
    ...(kernel.migration ? { migration: kernel.migration } : {}),
    skills: kernel.skills,
    modeManager: kernel.modeManager,
    tools: kernel.tools,
    listSubagents: kernel.listSubagents,
    getBranchGovernanceState: kernel.getBranchGovernanceState,
    listModes: kernel.listModes,
    getMode: kernel.getMode,
    close: kernel.close,
  };
}

/** 内部装配入口：仅供测试与内部装配取得 repo/registry/modeRegistry 引用；不通过 #agent/index.ts 暴露。 */
export function createAgentKernelWithInternals<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState> & { remoteTools: true }
): Promise<AgentKernel<TState> & AgentKernelInternals<TState> & { readonly remoteTools: RemoteToolChannel }>;
export function createAgentKernelWithInternals<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState>
): Promise<AgentKernel<TState> & AgentKernelInternals<TState> & { readonly remoteTools?: RemoteToolChannel }>;
export async function createAgentKernelWithInternals<TState = Record<string, unknown>>(
  config: CreateAgentKernelConfig<TState>
): Promise<AgentKernel<TState> & AgentKernelInternals<TState> & { readonly remoteTools?: RemoteToolChannel }> {
  validateKernelCapabilities(config);
  const capabilities = resolveKernelCapabilities(config);
  validateExtensionIds(config.extensions ?? []);
  const resolveModel = createModelResolver(config.models); // 统一内存模型目录与宿主提供的解析函数
  const modeRegistry = new ModeRegistry(
    [...(config.builtinModes ?? []), ...(config.modes ?? [])], // 预置模式统一注册为 host；配置接口仅允许修改自定义模式
    config.modeStore ? undefined : config.defaultModeId // 使用模式存储时，等自定义模式恢复后再设置默认模式
  );
  const registry = new CatalogRegistry<TState>(modeRegistry, getMetaToolNames(config.governance?.enableQuestions));
  const ownsRepo = !config.repo; // 宿主传入的仓储仍由宿主负责关闭
  let repo: SessionRepository<TState> | undefined;
  let assembled = false;

  try {
    repo = await openKernelRepository(config);
    return await assembleAgentKernel(config, {
      repo,
      ownsRepo,
      resolveModel,
      modeRegistry,
      registry,
      capabilities,
      onAssembled: () => {
        assembled = true;
      },
    });
  } catch (error) {
    if (assembled) {
      throw error; // 扩展装配失败由已完成的内核统一清理。
    }
    const errors: unknown[] = [];
    await collectCleanupError(errors, () => registry.summaryCache.dispose());
    if (ownsRepo) {
      await collectCleanupError(errors, () => repo?.close());
    }
    if (errors.length) {
      throw new AggregateError([error, ...errors], '内核装配失败，且资源清理失败', { cause: error });
    }
    throw error;
  }
}

function validateExtensionIds(extensions: readonly { readonly id: string }[]): void {
  const extensionIds = new Set<string>();
  for (const { id } of extensions) {
    if (!id.trim() || extensionIds.has(id)) {
      throw new Error(`Invalid or duplicate kernel extension ID: ${id}`);
    }
    extensionIds.add(id);
  }
}

async function collectCleanupError(errors: unknown[], operation: () => Promise<void> | void): Promise<void> {
  try {
    await operation();
  } catch (error) {
    errors.push(error);
  }
}

async function openKernelRepository<TState>(
  config: CreateAgentKernelConfig<TState>
): Promise<SessionRepository<TState>> {
  const { legacyStorage } = config;
  if (legacyStorage?.kind === 'sqlite' && !existsSync(legacyStorage.path)) {
    throw new Error('Legacy SQLite database not found');
  }
  if (config.repo) {
    return config.repo;
  }
  const primary = await openStorage<TState>(config.storage ?? { kind: 'sqlite', path: config.dbPath ?? ':memory:' });
  if (!legacyStorage) {
    return primary;
  }

  // 迁移仓储成功接管前，按打开的逆序释放两个库。
  let legacy: MigrationStorage<TState> | undefined;
  try {
    legacy = await openStorage<TState>(legacyStorage);
    return await MigratingRepository.open(primary, legacy, config.migration);
  } catch (error) {
    const errors: unknown[] = [];
    await collectCleanupError(errors, () => legacy?.close());
    await collectCleanupError(errors, () => primary.close());
    if (errors.length) {
      throw new AggregateError([error, ...errors], '迁移初始化失败，且资源清理失败', { cause: error });
    }
    throw error;
  }
}

async function openStorage<S>(
  storage: NonNullable<CreateAgentKernelConfig<S>['storage']>
): Promise<MigrationStorage<S>> {
  if (storage.kind === 'sqlite') {
    return new SqliteSessionRepository<S>(storage.path);
  }
  const { openPostgresRepository } = await import('#agent/storage/postgres/repository.ts');
  return openPostgresRepository<S>(storage);
}

/** 模式管理：恢复自定义模式，并在有运行或压缩进行时拒绝修改。 */
function createModeManager<TState>(
  config: CreateAgentKernelConfig<TState>,
  repo: SessionRepository<TState>,
  loader: BranchStateReducer,
  modeRegistry: ModeRegistry,
  refreshCatalog: () => void,
  service: () => AgentService<TState>
): ModeManager {
  return new ModeManager({
    registry: modeRegistry,
    store: config.modeStore, // 构造时读取已保存的自定义模式
    assertIdle: () => service().assertConfigurationIdle(), // 有运行或压缩正在进行时，禁止修改配置
    // 默认模式、子代理固定模式和活动分支正在使用的模式都不能删除。
    isInUse: async (modeId) => {
      if (modeId === config.defaultModeId || modeId === config.subagents?.modeId) {
        return true;
      }
      if (repo.isModeInUse) {
        return repo.isModeInUse(modeId, modeRegistry.getDefaultModeId());
      }
      for (const session of await repo.listSessions()) {
        const activeModeId =
          session.subagent?.modeId ?? loader.getBranchModeId(await repo.getActiveBranchMessages(session.id));
        if (activeModeId === modeId) {
          return true;
        }
      }
      return false;
    },
    onChanged: refreshCatalog,
  });
}

/** 通知宿主的技能导入钩子。单个钩子失败不影响其他钩子，也不回滚已提交的技能。 */
function notifySkillImported<TState>(
  hooks: AgentServiceHooks<TState>[],
  event: { sessionId: string; skill: SkillDefinition; analysis: SkillImportAnalysis; applied?: boolean }
): void {
  for (const hook of hooks) {
    if (!hook.onSkillImported) {
      continue;
    }
    observeHook('AgentKernel', `onSkillImported (skill "${event.skill.name}" already committed)`, () =>
      hook.onSkillImported?.(structuredClone(event))
    );
  }
}

function createBranchViews<TState>({ repo, registry }: KernelDependencies<TState>, loader: BranchStateReducer) {
  // 同一运行内禁止切分支。只复用同一叶的派生状态；无运行的外部查询始终独立回放。
  const runViews = new Map<
    string,
    {
      sessionId: string;
      leaf: string | null;
      lockedModeId?: string;
      revision: number;
      state: BranchGovernanceState;
    }
  >();
  const getBranchState = async (
    sessionId: string,
    activeRunId?: string,
    cache = true
  ): Promise<BranchGovernanceState> => {
    const session = await repo.getSession(sessionId);
    const lockedModeId = session?.subagent?.modeId;
    const view = activeRunId && runViews.get(activeRunId);
    if (
      view &&
      view.sessionId === sessionId &&
      view.leaf === session?.activeLeafId &&
      view.lockedModeId === lockedModeId &&
      view.revision === registry.governanceRevision
    ) {
      return view.state;
    }
    const branch = await repo.getActiveBranchMessages(sessionId);
    const state = loader.reduceFromBranch(branch, { activeRunId, lockedModeId });
    const leaf = branch.at(-1)?.id ?? null;
    if (cache && activeRunId && leaf === session?.activeLeafId) {
      runViews.set(activeRunId, { sessionId, leaf, lockedModeId, revision: registry.governanceRevision, state });
    }
    return state;
  };
  return { getBranchState, releaseRun: (runId: string) => runViews.delete(runId) };
}

async function loadKernelSkills<TState>(
  config: CreateAgentKernelConfig<TState>,
  { repo, registry, resolveModel, capabilities }: KernelDependencies<TState>
) {
  const skillStore = await loadHostCapabilities(config, repo, registry);
  const skills = createSkillLibrary(registry, skillStore, config.skillRoots ?? [], resolveModel);
  if (capabilities.loadImportedSkills) {
    await skills.restore();
  }
  // 要求技能持久化但仓储不支持时明确拒绝，不静默降级为仅内存导入。
  if (config.governance?.requireSkillPersistence && !skillStore) {
    throw new Error(
      'governance.requireSkillPersistence 已启用，但当前仓储未提供技能持久化能力（需要 saveImportedSkill/listImportedSkills）'
    );
  }
  return skills;
}

/** 按依赖顺序装配能力目录、治理工具、运行时和会话服务。 */
async function assembleAgentKernel<TState>(
  config: CreateAgentKernelConfig<TState>,
  dependencies: KernelDependencies<TState>
): Promise<AgentKernel<TState> & AgentKernelInternals<TState> & { readonly remoteTools?: RemoteToolChannel }> {
  const { repo, ownsRepo, resolveModel, modeRegistry, registry, capabilities } = dependencies;
  const hostHooks = normalizeHooks(config.hooks); // 统一为数组，后续按顺序通知宿主的扩展回调

  // 1. 准备模式管理：恢复自定义模式，并连接能力查询与工具调用入口。
  const loader = new BranchStateReducer(registry, modeRegistry); // 从能力目录加载条目，从消息分支还原治理状态
  const router = new ToolRouter<TState>(registry, modeRegistry, getMetaToolNames(config.governance?.enableQuestions));
  const refreshCatalog = (): void => {
    registry.syncModesFromRegistry();
    registry.summaryCache.recomputeNow(registry.listEntries()); // 模式变化后立即更新能力目录和摘要
  };

  // 模式管理和元工具需要回调会话服务；这些回调执行时，下方的 service 已完成初始化。
  let service!: AgentService<TState>;
  const modeManager = createModeManager(config, repo, loader, modeRegistry, refreshCatalog, () => service);
  if (config.defaultModeId) {
    modeRegistry.setDefaultModeId(config.defaultModeId); // 自定义模式恢复完毕后，默认模式才能被正确校验
  }

  const { catalogEnabled, skillImportEnabled, backgroundTaskToolsEnabled, resolvedBackgroundTasks } = capabilities;

  // 2. 准备会话治理状态：静态模式清单按会话固定，当前模式和技能从活动分支还原。
  const sessionContext = new SessionContext(
    modeRegistry,
    registry.summaryCache,
    !catalogEnabled ? Infinity : (config.governance?.maxInlineModes ?? 8)
  ); // 会话级冻结的模式清单与能力大纲
  const { getBranchState, releaseRun } = createBranchViews(dependencies, loader);

  // 3. 装载宿主能力：先登记技能与工具，再装配扩展与子代理只读白名单。
  const skills = await loadKernelSkills(config, dependencies);

  const contributors: ContextContributor<TState>[] = [];
  const authorizers: ExtensionToolAuthorizer<TState>[] = [];
  const hooks: AgentServiceHooks<TState>[] = [
    createContextContributionHook(contributors),
    {
      async beforeModelRequest({ sessionId, runId, request }) {
        if (!request.tools.some((spec) => registry.getTool(spec.name)?.catalog?.sessionGated)) {
          return;
        }
        const modeId = (await getBranchState(sessionId, runId)).activeModeId;
        const mode = modeId ? modeRegistry.require(modeId) : undefined;
        return {
          ...request,
          tools: request.tools.filter((spec) => {
            const tool = registry.getTool(spec.name);
            return !tool?.catalog?.sessionGated || evaluateModeToolAccess(mode, tool).allowed;
          }),
        };
      },
    },
  ];

  hooks.push(...hostHooks);

  if (catalogEnabled || modeRegistry.list().length > 0 || registry.listSkills().length > 0) {
    refreshCatalog();
  }
  const subagentOptions = config.subagents;
  const subagentPolicy = subagentOptions
    ? createSubagentPolicy(subagentOptions, registry, modeRegistry, getBranchState)
    : undefined;
  if (!config.extensions?.length) {
    subagentPolicy?.validateTools();
  }

  // 4. 注册治理元工具：模型用它们查询能力、导入技能、切换模式和管理后台任务。
  const getRunTools = registerKernelTools();
  function registerKernelTools() {
    const metaTools = createGovernanceMetaTools<TState>({
      registry,
      modeRegistry,
      router,
      getBranchState,
      skills,
      enableCatalogTools: catalogEnabled,
      enableSkillImport: skillImportEnabled,
      // 接入自定义模式存储时，默认提供切换入口
      enableModeSwitch: config.governance?.enableModeSwitch ?? (config.modeStore ? true : undefined),
      enableBackgroundTasks: backgroundTaskToolsEnabled,
      enableQuestions: config.governance?.enableQuestions,
      questionPolicy: config.governance?.questionPolicy,
      confirmBeforeModeSwitch: config.governance?.confirmBeforeModeSwitch,
      maxModeSwitchesPerRun: config.governance?.maxModeSwitchesPerRun,
      // 技能是全局配置变更：保存与目录注册在导入用例内完成后，事实立即发布，不依附工具消息提交。
      notifySkillImported: async ({ sessionId, skill, analysis, applied }) => {
        await service.notifyGovernanceEvent(sessionId, {
          type: 'skill_imported',
          sessionId,
          skillName: skill.name,
          category: skill.category ?? 'general',
          riskLevel: analysis.security.riskLevel,
          ...(applied !== undefined ? { applied } : {}),
        });
      },
      onSkillImported: (event) => notifySkillImported(hostHooks, event),
    });

    if (subagentPolicy && subagentOptions) {
      metaTools.push(createSpawnSubagentTool(() => service, subagentOptions)); // 配置了子代理才提供委派工具
    }
    if (config.governance?.enableToolOutputRead && config.blobStore) {
      metaTools.push(createToolOutputReadTool<TState>(config.blobStore));
    }
    registry.registerKernelTools(metaTools);

    // 直出工具按运行快照；扩展按会话策略单独暴露受控隐藏工具。
    const kernelTools = metaTools.map(({ name }) => registry.getTool(name)!);
    const kernelNames = new Set(kernelTools.map((tool) => tool.name));
    return () => [
      ...kernelTools,
      ...registry
        .listTools()
        .filter(
          (tool) =>
            !kernelNames.has(tool.name) &&
            ((tool.catalog?.visibility ?? 'direct') === 'direct' ||
              (tool.catalog?.visibility === 'hidden' && tool.catalog.sessionGated === true))
        ),
    ];
  }

  // 5. 创建会话服务：接入存储、运行时、审批、压缩和会话缓存的生命周期。
  const createInitialState = config.createInitialState ?? (() => ({}) as TState);
  service = new AgentService<TState>({
    repo,
    createInitialState,
    onSessionCreated: (sessionId) => {
      void skills.sync();
      // 固定新会话首次看到的模式清单与能力大纲
      sessionContext.lockSession(sessionId);
    },
    onSessionDeleted: (sessionId) => {
      sessionContext.releaseSession(sessionId);
    },
    onRunReleased: (runId) => {
      releaseRun(runId);
      registry.releaseRun(runId);
    },
    resolveModel,
    fallbackModel: config.fallbackModel,
    blobStore: config.blobStore,
    hooks,
    referencePolicy: config.referencePolicy,
    autoCompact: config.autoCompact,
    backgroundTasks: resolvedBackgroundTasks,
    subagentPolicy,
    approvalTimeoutMs: config.approvalTimeoutMs,
    compactionTimeoutMs: config.compactionTimeoutMs,
    compactionTimeouts: config.compactionTimeouts,
    compactionSystemPrompt: config.compactionSystemPrompt,
    // 工具可以声明禁止“本会话后续自动批准”，即使用户选择过会话级授权也要遵守。
    canAutoApproveTool: (toolName) => {
      const tool = registry.getTool(toolName);
      return Boolean(tool && tool.allowSessionAutoApprove !== false);
    },
    // 治理事实保留在消息树中；摘要只清理旧标记，当前权限由动态上下文呈现。
    prepareCompactionSummary: ({ summary }) => stripGovernanceMarkers(summary),
    getRunTools,
    runtime: createKernelRuntime(config, {
      registry,
      modeRegistry,
      loader,
      catalogEnabled,
      staticDirectTools: getRunTools(),
      getBranchState,
      sessionContext,
      resolveModel,
      subagentPolicy,
      authorizers,
      notify: async (sessionId, event) => await service.notifyGovernanceEvent(sessionId, event),
    }),
  });

  // 6. 按需开放宿主工具通道，返回内核组件与统一关闭入口。
  const remoteTools = config.remoteTools ? new RemoteToolBroker(registry) : undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  const assertLocalSource = (sourceId: string) => {
    if (closed) {
      throw new Error('Agent kernel is closed');
    }
    if (sourceId.startsWith('remote:')) {
      throw new Error(`Reserved remote tool source: ${sourceId}`);
    }
  };
  const tools: AgentKernel<TState>['tools'] = {
    listSources: () => registry.listToolSources(),
    upsertSource: (sourceId, definitions, options) => {
      assertLocalSource(sourceId);
      return registry.upsertToolSource(sourceId, definitions, options);
    },
    removeSource: (sourceId) => {
      assertLocalSource(sourceId);
      return registry.removeToolSource(sourceId);
    },
  };

  const textGenerator = createTextGenerator(resolveModel, 'Agent kernel is closing');
  const initialized: NonNullable<typeof config.extensions>[number][] = [];
  const close = (options?: { preservePendingApprovals?: boolean }) => (closing ??= closeKernel(options));
  async function closeKernel(options?: { preservePendingApprovals?: boolean }): Promise<void> {
    textGenerator.close();
    const errors: unknown[] = [];
    const cleanup = (operation: () => Promise<void> | void) => collectCleanupError(errors, operation);
    await cleanup(() => service.close(options));
    await cleanup(() => skills.close());
    await cleanup(() => remoteTools?.close());
    for (const extension of initialized.reverse()) {
      await cleanup(() => extension.close?.());
    }
    closed = true;
    await cleanup(() => registry.summaryCache.dispose());
    const blobs = config.blobStore;
    if (blobs instanceof FallbackBlobStore) {
      await cleanup(() => blobs.flush());
    }
    if (ownsRepo) {
      await cleanup(() => repo.close());
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, '关闭内核时发生多项错误');
    }
  }

  function setupExtensions() {
    for (const extension of config.extensions ?? []) {
      initialized.push(extension);
      const setup = extension.setup({
        tools,
        events: service.events,
        sessions: {
          getSession: async (id) => structuredClone(await repo.getSession(id)),
          getDomainState: async (id) => structuredClone(await repo.getDomainState(id)),
          getActiveBranch: async (id) => structuredClone(await repo.getActiveBranchMessages(id)),
          getActiveMode: async (id, runId) => {
            const modeId = (await getBranchState(id, runId, false)).activeModeId;
            return modeId ? modeRegistry.getReadonly(modeId) : undefined;
          },
          runWhileSessionIdle: (id, operation) => service.runWhileSessionIdle(id, operation),
        },
        appendReferences: (id, request) => service.appendReferences(id, request),
        queryEvents: (query) => service.queryEvents(query),
        registerToolAuthorizer: (authorizer) => {
          if (closing) {
            throw new Error('Agent kernel is closing');
          }
          authorizers.push(authorizer);
        },
        registerContextContributor: (contributor) => {
          if (closing) {
            throw new Error('Agent kernel is closing');
          }
          contributors.push(contributor);
        },
        registerHooks: (hook) => {
          if (closing) {
            throw new Error('Agent kernel is closing');
          }
          hostHooks.push(hook);
          hooks.push(hook);
        },
      }) as unknown;
      if (setup !== undefined) {
        void Promise.resolve(setup).catch((error) =>
          console.error(`[AgentKernel] 扩展 ${extension.id} 异步装配失败:`, error)
        );
        throw new Error(`Extension ${extension.id} must use synchronous setup`);
      }
    }
    if (config.extensions?.length) {
      subagentPolicy?.validateTools();
    }
  }

  dependencies.onAssembled();
  try {
    setupExtensions();
    skills.start(config.skillScanIntervalMs);
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], '扩展装配失败，且资源清理失败', { cause: error });
    }
    throw error;
  }
  return {
    ...(repo instanceof MigratingRepository
      ? { migration: { progress: () => repo.progress(), migrateNext: () => repo.migrateNext() } }
      : {}),
    generate: textGenerator.generate,
    service,
    tools,
    remoteTools,
    skills,
    modeManager,
    listSubagents: () =>
      subagentOptions && subagentPolicy ? [toPublicSubagentDefinition(subagentOptions, subagentPolicy)] : [],
    getBranchGovernanceState: (sessionId: string) => getBranchState(sessionId),
    listModes: () => modeRegistry.listReadonly(),
    getMode: (modeId: string) => modeRegistry.getReadonly(modeId),
    // 内部引用：仅供测试与内部装配使用，公共入口（#agent/index.ts）不会暴露这些字段。
    repo,
    registry,
    modeRegistry,
    close,
  };
}

/** 把不同形式的模型来源统一为解析函数，实际模型仍由每次运行明确选择。 */
function createModelResolver(source: KernelModelSource): (selection: ModelSelection) => ResolvedModelTarget {
  if (typeof source === 'function') {
    return source; // 宿主自行解析，例如读取 models.json
  }
  if (Array.isArray(source)) {
    return createMemoryModelResolver(source); // 直接传入内存模型目录
  }
  if ('defaultModelKey' in source) {
    throw new Error(DEFAULT_MODEL_UNSUPPORTED_MESSAGE);
  }
  return createMemoryModelResolver(source.entries);
}

/** 装载宿主技能、持久化导入的技能和宿主工具，返回可用的技能存储接口。 */
async function loadHostCapabilities<TState>(
  config: CreateAgentKernelConfig<TState>,
  repo: SessionRepository<TState>,
  registry: CatalogRegistry<TState>
): Promise<SkillStore | undefined> {
  for (const skill of config.skills ?? []) {
    registry.registerSkill(skill, { skipSummary: true }); // 启动批量装载后由 refreshCatalog 统一计算摘要
  }

  // 仓储同时支持保存和读取时，才接入技能持久化；删除能力为可选。
  const skillStore: SkillStore | undefined =
    repo.saveImportedSkill && repo.listImportedSkills
      ? {
          saveImportedSkills: repo.saveImportedSkills?.bind(repo),
          saveImportedSkill: repo.saveImportedSkill.bind(repo),
          listImportedSkills: repo.listImportedSkills.bind(repo),
          deleteImportedSkill: repo.deleteImportedSkill?.bind(repo),
        }
      : undefined;

  registry.registerTools(config.tools ?? []); // 注册宿主提供的业务工具
  return skillStore;
}
