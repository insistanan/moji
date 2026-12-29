/**
 * 同进程内嵌装配的完整参考实现（由 tsc 类型检查，文档直接引用本文件而非复制代码）。
 *
 * 演示：宿主业务工具、两种模式的审批差异、事件 sink、资源释放顺序。
 * 关键点：模式级 `custom` 审批优先于会话 `auto_allow`，仅靠工具声明拦不住自动放行。
 */
import { z } from 'zod';
import {
  attachAgentEventSink,
  BlobStore,
  createAgentKernel,
  createMemoryModelResolver,
  defineTool,
  SqliteSessionRepository,
  type AgentEventSink,
} from '#agent/index.ts';

/** 宿主自己的业务状态；底座只当不透明数据保存。 */
export interface HostState {
  workspaceId: string;
}

/** 宿主业务能力，由宿主注入，底座不感知实现。 */
export interface HostOrderService {
  findById(orderId: string): Promise<Record<string, unknown> | null>;
  refund(orderId: string, reason: string): Promise<Record<string, unknown>>;
  audit: { insertMany(events: readonly unknown[]): Promise<void> };
}

export async function createHostKernel(host: HostOrderService, paths: { db: string; blobs: string }) {
  const getOrderTool = defineTool({
    name: 'order_get',
    description: '按订单号查询订单详情',
    schema: z.object({ orderId: z.string().min(1) }),
    catalog: { visibility: 'direct', category: 'orders', tags: ['read', 'order'] },
    readOnly: true,
    concurrencySafe: true,
    requiresApproval: false,
    async execute(input, ctx) {
      const order = await host.findById(input.orderId);
      return order ? ctx.result.json(order) : ctx.result.error(`Order ${input.orderId} not found`);
    },
  });

  const refundOrderTool = defineTool({
    name: 'order_refund',
    description: '对指定订单发起退款',
    schema: z.object({ orderId: z.string().min(1), reason: z.string().min(1) }),
    catalog: { visibility: 'deferred', category: 'orders', tags: ['write', 'refund'] },
    readOnly: false,
    concurrencySafe: false,
    requiresApproval: true,
    allowSessionAutoApprove: false,
    async execute(input, ctx) {
      return ctx.result.json(await host.refund(input.orderId, input.reason));
    },
  });

  const repo = new SqliteSessionRepository<HostState>(paths.db);
  const kernel = await createAgentKernel<HostState>({
    repo,
    blobStore: new BlobStore(paths.blobs),
    models: createMemoryModelResolver([{ key: 'main', protocol: 'chat', modelId: 'MODEL_ID' }]),
    createInitialState: () => ({ workspaceId: 'default' }),
    tools: [getOrderTool, refundOrderTool],
    modes: [
      {
        id: 'support-readonly',
        name: '排查只读',
        description: '仅查询订单，不允许写操作',
        rolePrompt: 'Only inspect data and explain findings. Do not mutate business state.',
        toolPolicy: { readOnlyOnly: true },
      },
      {
        id: 'support-operator',
        name: '工单处理',
        description: '允许查询与人工审批后执行退款',
        rolePrompt: 'Verify order status before requesting refund approval.',
        // 模式级强制审批：即便会话切到 auto_allow 也必须人工确认。
        approvalPolicy: { mode: 'custom', resolve: (toolName) => (toolName === 'order_refund' ? true : undefined) },
      },
    ],
    defaultModeId: 'support-readonly',
    baseSystemPrompt: 'You are a customer support copilot. Always verify facts via tools.',
    buildDynamicContext: (state) => `Current Host State:\n${JSON.stringify(state)}`,
    autoCompact: { enabled: true },
    subagents: { modeId: 'support-readonly', toolNames: ['order_get'], maxDepth: 2 },
  });

  // 外部传入的 repo 由宿主在 kernel.close() 之后自行关闭。
  return { kernel, repo, sink: () => attachSink(kernel.service.events, host.audit) };
}

function attachSink(events: Parameters<typeof attachAgentEventSink>[0], audit: HostOrderService['audit']) {
  const sink: AgentEventSink = { writeBatch: async (batch) => audit.insertMany(batch) };
  return attachAgentEventSink(events, sink);
}

/** 资源释放顺序：先停止观察，再等缓冲落盘，最后关闭内核与宿主自建连接。 */
export async function shutdown(
  host: Awaited<ReturnType<typeof createHostKernel>>,
  sink: { unsubscribe(): void; flush(): Promise<void> }
) {
  try {
    sink.unsubscribe();
    await sink.flush();
  } finally {
    try {
      await host.kernel.close();
    } finally {
      await host.repo.close();
    }
  }
}
