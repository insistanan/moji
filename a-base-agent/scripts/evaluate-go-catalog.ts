// 从仓库根目录运行 node --experimental-transform-types scripts/evaluate-go-catalog.ts。
// 扩充版编目检索评测：覆盖原有 Go 宿主与扩展多领域编目共 46 条查询（中英混合、拼写错误、相近候选、
// Schema 参数反查、antiTriggers 负向过滤、mutexGroup 互斥槽位与偏好惯性、噪音防误召回），
// 并对比极简词重合基线、纯 Exact+BM25 基线与完整 CatalogSearch 的 Top-1 / Top-3 召回率、误召回率与耗时。
import { z } from 'zod';
import {
  createAgentKernel,
  defineTool,
  type CatalogSearchResponse,
  type ModelAdapter,
  type SkillDefinition,
  type ToolDefinition,
} from '#agent/index.ts';
import { CatalogRegistry, CatalogSearch, ModeRegistry } from '#agent/governance/index.ts';
import type { BranchGovernanceState } from '#agent/governance/branch-state.ts';
import { tokenizeHybrid } from '#agent/core/text-similarity.ts';
import { createBuiltinModes } from '#agent/governance/modes/builtin-modes.ts';
import { workspaceTools } from '../hosts/go-app/sidecar/workspace-tools.ts';

function createEmptyBranchState(activeModeId: string | null): BranchGovernanceState {
  return {
    activeModeId,
    loadedTools: new Set(),
    loadedSkills: new Map(),
    affinityByMode: new Map(),
    mutexWinnerByMode: new Map(),
    seenCatalogVersion: null,
    modeSwitchesInLatestRun: 0,
  };
}

const noop = () => 'ok';

const extendedTools: ToolDefinition<any, any>[] = [
  defineTool({
    name: 'db_query_readonly',
    description: '执行只读 SQL 查询，返回表记录预览与统计聚合结果。',
    schema: z.object({ sqlQuery: z.string(), maxRows: z.number().optional(), databaseName: z.string().optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'database',
      tags: ['sql', 'query', 'readonly', 'select', '数据库', '查询'],
      triggers: ['查表', '只读查询', 'sql query'],
      antiTriggers: ['migration', 'migrate', 'drop', 'alter', '变更表结构'],
      mutexGroup: 'db_engine',
      isDefault: true,
      priority: 5,
    },
    execute: noop,
  }),
  defineTool({
    name: 'db_migrate_schema',
    description: '执行数据库表结构 DDL 迁移脚本，创建或修改索引与列。',
    schema: z.object({ migrationSql: z.string(), dryRun: z.boolean().optional(), targetEnv: z.string() }),
    catalog: {
      visibility: 'deferred',
      category: 'database',
      tags: ['sql', 'ddl', 'migration', 'schema', '表结构', '迁移'],
      triggers: ['变更表结构', 'db migration', 'schema migrate'],
      antiTriggers: ['readonly', '只读'],
      mutexGroup: 'db_engine',
      priority: 2,
    },
    execute: noop,
  }),
  defineTool({
    name: 'order_get_detail',
    description: '按订单号查询电商订单详情、支付状态和物流轨迹。',
    schema: z.object({ orderId: z.string(), includeLogistics: z.boolean().optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'commerce',
      tags: ['order', 'payment', 'logistics', '订单', '查询'],
      triggers: ['查订单', 'order detail'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'order_refund_payment',
    description: '对已支付订单发起原路退款，支持部分金额退款与原因登记。',
    schema: z.object({ orderId: z.string(), refundAmountCents: z.number(), refundReason: z.string() }),
    catalog: {
      visibility: 'deferred',
      category: 'commerce',
      tags: ['order', 'refund', 'payment', '退款', '订单'],
      triggers: ['订单退款', '发起退款', 'refund order'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'invoice_export_pdf',
    description: '根据账单编号生成并导出 PDF 格式电子发票文件。',
    schema: z.object({
      invoiceNumber: z.string(),
      locale: z.string().optional(),
      includeTaxBreakdown: z.boolean().optional(),
    }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'finance',
      tags: ['invoice', 'pdf', 'export', '发票', '导出', '账单'],
      triggers: ['导出发票', '生成pdf发票', 'export invoice'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'http_get_json',
    description: '发送只读 HTTP GET 请求拉取外部 REST API 的 JSON 数据。',
    schema: z.object({ endpointUrl: z.string(), queryParams: z.record(z.string(), z.string()).optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'network',
      tags: ['http', 'rest', 'api', 'get', 'json', '拉取'],
      triggers: ['调接口', 'fetch json', 'http get'],
      antiTriggers: ['webhook', 'post', '回调签名'],
      mutexGroup: 'http_client',
      isDefault: true,
    },
    execute: noop,
  }),
  defineTool({
    name: 'http_post_webhook',
    description: '向外部系统推送带 HMAC 签名的 Webhook 回调事件。',
    schema: z.object({ webhookUrl: z.string(), signingSecret: z.string(), payloadBody: z.string() }),
    catalog: {
      visibility: 'deferred',
      category: 'network',
      tags: ['http', 'webhook', 'hmac', 'post', '回调', '签名'],
      triggers: ['发webhook', '推送回调', 'webhook signature'],
      mutexGroup: 'http_client',
    },
    execute: noop,
  }),
  defineTool({
    name: 'deploy_staging_release',
    description: '将指定构建版本号发布部署到预发测试（staging）环境。',
    schema: z.object({ buildTag: z.string(), rollbackOnFail: z.boolean().optional() }),
    catalog: {
      visibility: 'deferred',
      category: 'devops',
      tags: ['deploy', 'staging', 'release', '预发', '部署'],
      triggers: ['发布预发', 'deploy staging'],
      antiTriggers: ['production', 'prod', '线上', '生产'],
      mutexGroup: 'deploy_target',
      isDefault: true,
      priority: 10,
    },
    execute: noop,
  }),
  defineTool({
    name: 'deploy_production_release',
    description: '执行生产（production）环境正式上线发布，需要变更审批单号。',
    schema: z.object({ buildTag: z.string(), changeTicketId: z.string(), canaryPercent: z.number().optional() }),
    catalog: {
      visibility: 'deferred',
      category: 'devops',
      tags: ['deploy', 'production', 'prod', 'release', '上线', '生产', '发布'],
      triggers: ['生产发布', '线上发版', 'deploy prod'],
      antiTriggers: ['staging', '预发', '测试环境'],
      mutexGroup: 'deploy_target',
      priority: 1,
    },
    execute: noop,
  }),
  defineTool({
    name: 'log_search_trace',
    description: '按 traceId 或关键字检索分布式服务错误日志与调用链路。',
    schema: z.object({
      traceId: z.string().optional(),
      serviceName: z.string(),
      timeRangeMinutes: z.number().optional(),
    }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'observability',
      tags: ['logs', 'trace', 'debug', '日志', '链路', '排查'],
      triggers: ['查日志', '追踪trace', 'search logs'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'metrics_query_promql',
    description: '执行 PromQL 表达式查询 CPU、内存与接口 P99 延迟监控指标。',
    schema: z.object({ promqlExpr: z.string(), stepSeconds: z.number().optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'observability',
      tags: ['metrics', 'prometheus', 'promql', 'latency', '监控', '指标'],
      triggers: ['查监控', 'p99延迟', 'promql'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'cache_invalidate_key',
    description: '清理 Redis 缓存指定键前缀，用于配置刷新或脏数据修复。',
    schema: z.object({ cacheKeyPrefix: z.string(), namespace: z.string().optional() }),
    catalog: {
      visibility: 'deferred',
      category: 'infrastructure',
      tags: ['redis', 'cache', 'purge', 'invalidate', '缓存', '清理'],
      triggers: ['清缓存', 'flush redis', 'invalidate cache'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'search_web_docs',
    description: '使用官方搜索引擎检索外部技术文档和公开网页资料。',
    schema: z.object({ searchQuery: z.string(), maxResults: z.number().optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'search',
      tags: ['web', 'search', 'docs', '联网', '搜索'],
      mutexGroup: 'web_search',
      isDefault: true,
      priority: 8,
    },
    execute: noop,
  }),
  defineTool({
    name: 'search_web_fallback',
    description: '备用网页检索服务，当默认搜索限流时用于查询外部网页资料。',
    schema: z.object({ searchQuery: z.string(), regionCode: z.string().optional() }),
    readOnly: true,
    catalog: {
      visibility: 'deferred',
      category: 'search',
      tags: ['web', 'search', 'fallback', '网页', '搜索'],
      mutexGroup: 'web_search',
      priority: 2,
    },
    execute: noop,
  }),
  defineTool({
    name: 'send_slack_alert',
    description: '向团队 Slack 频道发送告警或值班通知消息。',
    schema: z.object({ channelId: z.string(), alertMessage: z.string(), severityLevel: z.string().optional() }),
    catalog: {
      visibility: 'deferred',
      category: 'notification',
      tags: ['slack', 'alert', 'notify', '告警', '通知'],
      triggers: ['发slack通知', '值班告警'],
    },
    execute: noop,
  }),
  defineTool({
    name: 'send_email_report',
    description: '向指定收件人发送带附件的 HTML 周报或账单邮件。',
    schema: z.object({ recipientEmail: z.string(), emailSubject: z.string(), htmlBody: z.string() }),
    catalog: {
      visibility: 'deferred',
      category: 'notification',
      tags: ['email', 'smtp', 'report', '邮件', '周报'],
      triggers: ['发邮件', '发送周报'],
    },
    execute: noop,
  }),
];

const extendedSkills: SkillDefinition[] = [
  {
    name: 'incident-root-cause-triage',
    description: '线上故障根因排查标准流程：先查监控指标与链路日志，再决定是否清缓存或回滚。',
    category: 'observability',
    tags: ['incident', 'triage', 'logs', 'metrics', '故障', '排查', '值班'],
    triggers: ['线上告警排查', 'incident triage', '根因分析'],
    recommendedTools: ['metrics_query_promql', 'log_search_trace'],
    instructions: '先查 P99 指标，再按 traceId 定位错误堆栈。',
  },
  {
    name: 'safe-database-change-review',
    description: '数据库表结构变更上线前评审规范：先只读验证行数，再执行 dryRun 迁移。',
    category: 'database',
    tags: ['sql', 'ddl', 'migration', 'review', '数据库', '变更'],
    triggers: ['表结构变更规范', 'ddl review'],
    recommendedTools: ['db_query_readonly', 'db_migrate_schema'],
    instructions: '禁止无 dryRun 直接在高峰期执行锁表 DDL。',
  },
  {
    name: 'commerce-refund-audit',
    description: '电商售后退款风控核验流程：先核对订单与物流签收状态，再决定原路退款。',
    category: 'commerce',
    tags: ['order', 'refund', 'audit', '售后', '退款', '风控'],
    triggers: ['退款审核', '售后退款流程'],
    recommendedTools: ['order_get_detail', 'order_refund_payment'],
    instructions: '核验签收状态与已退金额后执行退款。',
  },
  {
    name: 'release-checklist-workflow',
    description: '版本发布核对清单：预发验证通过后再走生产灰度上线并通知值班频道。',
    category: 'devops',
    tags: ['deploy', 'release', 'canary', '发版', '灰度', '上线'],
    triggers: ['发版流程', 'release checklist'],
    recommendedTools: ['deploy_staging_release', 'deploy_production_release'],
    instructions: '先部署 staging 回归，再按 canaryPercent 灰度生产。',
  },
];

const HOST_MODES = createBuiltinModes();
const HOST_SKILLS: typeof extendedSkills = [
  { name: 'project-overview', description: 'workspace inspect source/config files', instructions: '阅读入口' },
  { name: 'code-review', description: 'review changes', instructions: '检查修改' },
];
const allTools = [...workspaceTools, ...extendedTools];
const allSkills = [...HOST_SKILLS, ...extendedSkills];

interface EvalCase {
  group: string;
  query: string;
  kind: 'tool' | 'skill' | 'all';
  expected: string | null; // null 表示无关噪音，期望返回空列表
  affinity?: Record<string, number>;
  pinnedMutex?: Record<string, string>;
}

const cases: EvalCase[] = [
  // 1. 原有 go-app 宿主样本 (6条)
  { group: 'go-host', query: '精确替换', kind: 'tool', expected: 'edit_file' },
  { group: 'go-host', query: 'edit file', kind: 'tool', expected: 'edit_file' },
  { group: 'go-host', query: 'read file', kind: 'tool', expected: 'read_file' },
  { group: 'go-host', query: 'workspace inspect', kind: 'skill', expected: 'project-overview' },
  { group: 'go-host', query: 'review changes', kind: 'skill', expected: 'code-review' },
  { group: 'go-host', query: 'source/config files', kind: 'skill', expected: 'project-overview' },

  // 2. 精确与前缀名称查询 (6条)
  { group: 'exact-prefix', query: 'order_refund_payment', kind: 'tool', expected: 'order_refund_payment' },
  { group: 'exact-prefix', query: 'invoice_export', kind: 'tool', expected: 'invoice_export_pdf' },
  { group: 'exact-prefix', query: 'metrics_query', kind: 'tool', expected: 'metrics_query_promql' },
  { group: 'exact-prefix', query: 'cache_invalidate', kind: 'tool', expected: 'cache_invalidate_key' },
  { group: 'exact-prefix', query: 'incident-root-cause', kind: 'skill', expected: 'incident-root-cause-triage' },
  { group: 'exact-prefix', query: 'grep', kind: 'tool', expected: 'grep' },

  // 3. 中英混合与自然语言查询 (10条)
  { group: 'bilingual', query: '给订单发起原路退款', kind: 'tool', expected: 'order_refund_payment' },
  { group: 'bilingual', query: '导出 pdf 电子发票', kind: 'tool', expected: 'invoice_export_pdf' },
  { group: 'bilingual', query: '查询订单物流轨迹', kind: 'tool', expected: 'order_get_detail' },
  { group: 'bilingual', query: '按 traceId 排查分布式错误日志', kind: 'tool', expected: 'log_search_trace' },
  { group: 'bilingual', query: '查询接口 P99 延迟指标', kind: 'tool', expected: 'metrics_query_promql' },
  { group: 'bilingual', query: '清理 Redis 脏数据缓存', kind: 'tool', expected: 'cache_invalidate_key' },
  { group: 'bilingual', query: '推送带 HMAC 签名的 webhook 回调', kind: 'tool', expected: 'http_post_webhook' },
  { group: 'bilingual', query: '发送值班告警到 Slack 频道', kind: 'tool', expected: 'send_slack_alert' },
  { group: 'bilingual', query: '线上故障根因排查流程', kind: 'skill', expected: 'incident-root-cause-triage' },
  { group: 'bilingual', query: '电商售后退款风控核验', kind: 'skill', expected: 'commerce-refund-audit' },

  // 4. 拼写错误 / 模糊容错 (7条)
  { group: 'typo', query: 'edit_flie', kind: 'tool', expected: 'edit_file' },
  { group: 'typo', query: 'read_flie', kind: 'tool', expected: 'read_file' },
  { group: 'typo', query: 'invocie_export_pdf', kind: 'tool', expected: 'invoice_export_pdf' },
  { group: 'typo', query: 'order_refnd_paymnt', kind: 'tool', expected: 'order_refund_payment' },
  { group: 'typo', query: 'send_slak_alret', kind: 'tool', expected: 'send_slack_alert' },
  { group: 'typo', query: 'cach_invalidte_key', kind: 'tool', expected: 'cache_invalidate_key' },
  { group: 'typo', query: 'log_serch_trce', kind: 'tool', expected: 'log_search_trace' },

  // 5. Schema 参数字段反查 (6条)
  { group: 'schema', query: 'offsetLine limitLines', kind: 'tool', expected: 'read_file' },
  { group: 'schema', query: 'refundAmountCents refundReason', kind: 'tool', expected: 'order_refund_payment' },
  { group: 'schema', query: 'signingSecret payloadBody', kind: 'tool', expected: 'http_post_webhook' },
  { group: 'schema', query: 'canaryPercent changeTicketId', kind: 'tool', expected: 'deploy_production_release' },
  { group: 'schema', query: 'recipientEmail htmlBody', kind: 'tool', expected: 'send_email_report' },
  { group: 'schema', query: 'includeTaxBreakdown invoiceNumber', kind: 'tool', expected: 'invoice_export_pdf' },

  // 6. 相近候选与 antiTriggers 区分 (5条)
  { group: 'disambiguate', query: 'readonly sql query', kind: 'tool', expected: 'db_query_readonly' },
  { group: 'disambiguate', query: 'sql migration alter schema', kind: 'tool', expected: 'db_migrate_schema' },
  { group: 'disambiguate', query: 'deploy staging release', kind: 'tool', expected: 'deploy_staging_release' },
  { group: 'disambiguate', query: 'deploy production release', kind: 'tool', expected: 'deploy_production_release' },
  { group: 'disambiguate', query: '拉取 REST API JSON 数据', kind: 'tool', expected: 'http_get_json' },

  // 7. 互斥槽位默认项 & 会话偏好惯性 (3条)
  { group: 'mutex-affinity', query: 'web search 搜索外部资料', kind: 'tool', expected: 'search_web_docs' },
  {
    group: 'mutex-affinity',
    query: 'web search 搜索外部资料',
    kind: 'tool',
    expected: 'search_web_fallback',
    pinnedMutex: { web_search: 'search_web_fallback' },
  },
  {
    group: 'mutex-affinity',
    query: '发送通知消息',
    kind: 'tool',
    expected: 'send_email_report',
    affinity: { send_email_report: 3 },
  },

  // 8. 无关噪音防误召回 (3条)
  { group: 'noise', query: 'zxqvbnm qwertyuiop', kind: 'all', expected: null },
  { group: 'noise', query: '明天的天气怎么样适合去爬山吗', kind: 'all', expected: null },
  { group: 'noise', query: 'quantum banana telescope', kind: 'all', expected: null },
];

// 基线 1：仅按名称与标签的完整词重合数排序（原脚本基线）
function words(text: string) {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function baselineWordOverlap(query: string, kind: 'tool' | 'skill' | 'all'): string[] {
  const terms = new Set(words(query));
  const entries = [
    ...(kind === 'skill' ? [] : allTools.map((t) => ({ name: t.name, tags: t.catalog?.tags ?? [] }))),
    ...(kind === 'tool' ? [] : allSkills.map((s) => ({ name: s.name, tags: s.tags ?? [] }))),
  ];
  return entries
    .map(({ name, tags }) => {
      const fields = new Set(words([name, ...tags].join(' ')));
      const score = [...terms].filter((term) => fields.has(term)).length;
      return { name, score, exact: name === query.toLowerCase() };
    })
    .filter((entry) => entry.score > 0 || entry.exact)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((item) => item.name);
}

// 基线 2：仅 Exact + BM25（共享含 Schema 的索引，不含 N-gram、antiTriggers、Mutex/Affinity）
function baselineExactBm25(registry: CatalogRegistry<any>, query: string, kind: 'tool' | 'skill' | 'all'): string[] {
  const qLower = query.trim().toLowerCase();
  const tokens = new Set(tokenizeHybrid(query));
  const bm25 = registry.ensureBm25Index();
  return registry
    .listEntries()
    .filter((e) => (kind === 'all' ? true : e.kind === kind))
    .map((e) => {
      const exact = e.name.toLowerCase() === qLower ? 10 : e.name.toLowerCase().startsWith(qLower) ? 5 : 0;
      const bm = bm25.score(`${e.kind}:${e.name}`, tokens) * 1.2;
      return { name: e.name, score: exact + bm, hit: exact > 0 || bm > 0.06 };
    })
    .filter((x) => x.hit)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((x) => x.name);
}

// 1. 端到端冒烟验证（通过真实 AgentKernel + catalog_search 元工具执行原始 6 条 Go 宿主查询）
for (const c of cases.slice(0, 6)) {
  let reply: CatalogSearchResponse | undefined;
  const adapter: ModelAdapter = {
    protocol: 'chat',
    async *stream(request) {
      const result = request.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_result');
      if (!result) {
        yield {
          type: 'tool_call_done',
          id: 'search',
          name: 'catalog_search',
          input: { query: c.query, kind: c.kind, autoLoad: true, limit: 3 },
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
        return;
      }
      const part = result.content[0];
      if (result.isError || part?.type !== 'text') {
        throw new Error(`读取编目结果失败：${c.query}`);
      }
      reply = JSON.parse(part.text.split('\n\n')[0]);
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const kernel = await createAgentKernel({
    models: [{ key: 'eval', modelId: 'eval', protocol: adapter.protocol, adapter }],
    tools: [...workspaceTools],
    skills: HOST_SKILLS,
    modes: HOST_MODES,
    defaultModeId: 'code',
    runtimeOptions: { maxTurns: 2 },
  });
  try {
    const session = await kernel.service.createSession('检索冒烟');
    const run = await (await kernel.service.startRun(session.id, { modelKey: 'eval', input: c.query })).completion;
    if (run.status !== 'completed' || !reply) {
      throw new Error(`端到端编目查询失败：${c.query}`);
    }
  } finally {
    await kernel.close();
  }
}

// 2. 全量 46 条多维评测与对照统计
const modeRegistry = new ModeRegistry(HOST_MODES, 'code');
const registry = new CatalogRegistry(modeRegistry);
registry.registerTools(allTools);
for (const skill of allSkills) {
  registry.registerSkill(skill, { skipSummary: true });
}
registry.syncModesFromRegistry();
const catalogSearch = new CatalogSearch(registry, modeRegistry);

interface StrategyStats {
  top1: number;
  top3: number;
  positiveTotal: number;
  noiseClean: number;
  noiseTotal: number;
  totalMs: number;
  groupHits: Map<string, number>;
  misses: Array<{ group: string; query: string; expected: string | null; got: string[] }>;
}

const stats: Record<'word_overlap' | 'exact_bm25' | 'hybrid', StrategyStats> = {
  word_overlap: {
    top1: 0,
    top3: 0,
    positiveTotal: 0,
    noiseClean: 0,
    noiseTotal: 0,
    totalMs: 0,
    groupHits: new Map(),
    misses: [],
  },
  exact_bm25: {
    top1: 0,
    top3: 0,
    positiveTotal: 0,
    noiseClean: 0,
    noiseTotal: 0,
    totalMs: 0,
    groupHits: new Map(),
    misses: [],
  },
  hybrid: {
    top1: 0,
    top3: 0,
    positiveTotal: 0,
    noiseClean: 0,
    noiseTotal: 0,
    totalMs: 0,
    groupHits: new Map(),
    misses: [],
  },
};

function record(bucket: StrategyStats, c: EvalCase, got: string[], elapsedMs: number) {
  bucket.totalMs += elapsedMs;
  const hit = c.expected === null ? got.length === 0 : got[0] === c.expected;
  if (hit) {
    bucket.groupHits.set(c.group, (bucket.groupHits.get(c.group) ?? 0) + 1);
  }
  if (c.expected === null) {
    bucket.noiseTotal++;
    if (got.length === 0) {
      bucket.noiseClean++;
    } else {
      bucket.misses.push({ group: c.group, query: c.query, expected: null, got });
    }
    return;
  }
  bucket.positiveTotal++;
  if (got[0] === c.expected) {
    bucket.top1++;
  }
  if (got.includes(c.expected)) {
    bucket.top3++;
  } else {
    bucket.misses.push({ group: c.group, query: c.query, expected: c.expected, got });
  }
}

for (const c of cases) {
  const t0 = performance.now();
  const rWord = baselineWordOverlap(c.query, c.kind);
  record(stats.word_overlap, c, rWord, performance.now() - t0);

  const t1 = performance.now();
  const rBm25 = baselineExactBm25(registry, c.query, c.kind);
  record(stats.exact_bm25, c, rBm25, performance.now() - t1);

  const state = createEmptyBranchState('code');
  if (c.affinity) {
    const map = new Map(Object.entries(c.affinity));
    state.affinityByMode.set('code', map);
  }
  if (c.pinnedMutex) {
    const map = new Map(Object.entries(c.pinnedMutex));
    state.mutexWinnerByMode.set('code', map);
  }
  const t2 = performance.now();
  const rHybrid = catalogSearch.search({ query: c.query, kind: c.kind, limit: 3, state }).items.map((i) => i.name);
  record(stats.hybrid, c, rHybrid, performance.now() - t2);
}

console.log(`Total catalog entries: ${registry.listEntries().length}, eval queries: ${cases.length}`);
console.table(
  Object.entries(stats).map(([strategy, s]) => ({
    strategy,
    top1: `${s.top1}/${s.positiveTotal} (${((s.top1 / s.positiveTotal) * 100).toFixed(1)}%)`,
    top3: `${s.top3}/${s.positiveTotal} (${((s.top3 / s.positiveTotal) * 100).toFixed(1)}%)`,
    noiseClean: `${s.noiseClean}/${s.noiseTotal}`,
    avgMs: (s.totalMs / cases.length).toFixed(3),
  }))
);

if (stats.hybrid.misses.length > 0) {
  console.log('\nHybrid misses / false positives:');
  for (const m of stats.hybrid.misses) {
    console.log(`  [${m.group}] "${m.query}" expected=${m.expected} got=${JSON.stringify(m.got)}`);
  }
}

// 输出分组细分，定位哪一类查询存在短板
const groups = [...new Set(cases.map((c) => c.group))];
const groupRows = groups.map((group) => {
  const subset = cases.filter((c) => c.group === group);
  const hits = (key: keyof typeof stats) => stats[key].groupHits.get(group) ?? 0;
  return {
    group,
    count: subset.length,
    word_overlap: `${hits('word_overlap')}/${subset.length}`,
    exact_bm25: `${hits('exact_bm25')}/${subset.length}`,
    hybrid: `${hits('hybrid')}/${subset.length}`,
  };
});
console.log('\nPer-group Top-1 (or noise clean):');
console.table(groupRows);
