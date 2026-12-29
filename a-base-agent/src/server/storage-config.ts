import type { CreateAgentKernelConfig } from '#agent/index.ts';

type Storage = NonNullable<CreateAgentKernelConfig['storage']>;

/** 主库独立选择，迁移来源只用于读取旧数据。 */
export function readServerStorage(env: NodeJS.ProcessEnv = process.env): { storage: Storage; legacyStorage?: Storage } {
  const url = env.AGENT_POSTGRES_URL;
  const path = env.AGENT_DB_PATH;
  const legacyPath = env.AGENT_LEGACY_DB_PATH;
  if (url !== undefined && (!url.trim() || path !== undefined)) {
    throw new Error('AGENT_POSTGRES_URL 必须非空，且不能与 AGENT_DB_PATH 同时配置');
  }
  return {
    storage: url ? { kind: 'postgres', connectionString: url } : { kind: 'sqlite', path: path ?? './data/agent.db' },
    ...(legacyPath ? { legacyStorage: { kind: 'sqlite', path: legacyPath } } : {}),
  };
}
