/**
 * 模型配置 HTTP 适配：校验、持久化和凭证处理由 ModelsStore 统一负责。
 * 所有成功响应经过公开视图；文件失败交给统一错误处理中间件返回 500。
 */
import type { Express } from 'express';
import type { ModelsStore, ProtocolFamily, ProtocolHealthEntry } from '#agent/index.ts';
import { ModelConfigError, PROTOCOL_FAMILIES } from '#agent/transport.ts';

export function registerModelRoutes(
  app: Express,
  store: ModelsStore,
  storageKind: 'sqlite' | 'postgres' = 'sqlite'
): void {
  const storage = storageKind === 'postgres' ? 'postgres' : 'node:sqlite';
  app.get('/api/health', (_req, res) => {
    const pub = store.toPublicConfig();
    const protocols = {} as Record<ProtocolFamily, ProtocolHealthEntry>;
    for (const protocol of PROTOCOL_FAMILIES) {
      const config = pub.protocols[protocol];
      protocols[protocol] = { configured: config.configured, baseURL: config.baseUrl ?? null };
    }
    res.json({ ok: true, protocols, storage, modelsFile: pub.filePath });
  });
  app.get('/api/models', (_req, res) => {
    res.json(store.toPublicConfig());
  });
  // 在参数路由前明确拒绝旧接口，避免 default 被当作模型 key。
  app.all('/api/models/default', () => {
    throw new ModelConfigError('DEFAULT_MODEL_UNSUPPORTED', '不支持默认模型');
  });
  app.post('/api/models', (req, res) => {
    const { config, entry } = store.upsertModel(req.body);
    const pub = store.toPublicConfig(config);
    res.status(201).json({ entry: pub.models.find((model) => model.key === entry.key), config: pub });
  });
  app.patch('/api/models/protocols/:protocol', (req, res) => {
    res.json(store.updateProtocol(req.params.protocol as ProtocolFamily, req.body));
  });
  app.patch('/api/models/:key', (req, res) => {
    const { config, entry } = store.upsertModel(req.body, req.params.key);
    const pub = store.toPublicConfig(config);
    res.json({ entry: pub.models.find((model) => model.key === entry.key), config: pub });
  });
  app.delete('/api/models/:key', (req, res) => {
    res.json(store.toPublicConfig(store.deleteModel(req.params.key)));
  });
}
