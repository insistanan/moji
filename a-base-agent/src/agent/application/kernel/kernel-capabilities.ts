import type { CreateAgentKernelConfig } from './kernel-config.ts';

export interface KernelCapabilities {
  catalogEnabled: boolean;
  skillImportEnabled: boolean;
  backgroundTaskToolsEnabled: boolean;
  loadImportedSkills: boolean;
  resolvedBackgroundTasks: CreateAgentKernelConfig['backgroundTasks'];
}

/** 装配期一次确定预设、显式覆盖与能力前置条件，业务路径不重复判断 profile。 */
export function resolveKernelCapabilities<TState>(config: CreateAgentKernelConfig<TState>): KernelCapabilities {
  const minimal = config.profile === 'minimal';
  const catalogEnabled = config.governance?.enableCatalogTools ?? !minimal;
  const skillImportEnabled = config.governance?.enableSkillImport ?? !minimal;
  const backgroundTasksEnabled =
    config.backgroundTasks?.enabled ??
    (minimal ? Boolean(config.subagents) || config.governance?.enableBackgroundTasks === true : undefined);
  const backgroundTaskToolsEnabled =
    backgroundTasksEnabled === false ? false : (config.governance?.enableBackgroundTasks ?? !minimal);
  const resolvedBackgroundTasks =
    backgroundTasksEnabled !== undefined
      ? { ...config.backgroundTasks, enabled: backgroundTasksEnabled }
      : config.backgroundTasks;
  const loadImportedSkills =
    catalogEnabled || Boolean(config.skills?.length) || Boolean(config.governance?.requireSkillPersistence);
  return {
    catalogEnabled,
    skillImportEnabled,
    backgroundTaskToolsEnabled,
    loadImportedSkills,
    resolvedBackgroundTasks,
  };
}

/** 在创建仓储与目录资源前拒绝已知无效组合，不静默放宽限制。 */
export function validateKernelCapabilities<TState>(config: CreateAgentKernelConfig<TState>): void {
  if (config.subagents && config.backgroundTasks?.enabled === false) {
    throw new Error('subagents requires background tasks');
  }
  if (config.governance?.enableToolOutputRead && !config.blobStore) {
    throw new Error('governance.enableToolOutputRead requires blobStore to be configured');
  }
  if (config.storage && (config.repo || config.dbPath !== undefined)) {
    throw new Error('storage cannot be combined with repo or dbPath');
  }
  if (config.legacyStorage && !config.storage) {
    throw new Error('legacyStorage requires explicit storage');
  }
  if (config.legacyStorage && config.storage?.kind === 'sqlite' && config.storage.path === ':memory:') {
    throw new Error('Migration requires persistent storage');
  }
}
