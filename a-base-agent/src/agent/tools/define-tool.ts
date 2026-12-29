/**
 * 极简工具定义 SDK（defineTool）：
 * 供外部宿主快速声明强类型、带编目元数据、动态审批与容错封装的 Agent 工具，
 * 无需手写冗长的 ToolExecutionOutput 样板结构。
 */
import type { z } from 'zod';
import type {
  ToolCatalogMeta,
  ToolContext,
  ToolDefinition,
  ToolExecutionOutput,
  ToolResultPart,
} from '#agent/protocol/types.ts';

/** 工具返回辅助构建器，传给 defineTool 的 execute 回调使用。 */
export interface ToolResultHelpers {
  text: (text: string, metadata?: Record<string, unknown>) => ToolExecutionOutput;
  json: (data: unknown, metadata?: Record<string, unknown>) => ToolExecutionOutput;
  error: (message: string, metadata?: Record<string, unknown>) => ToolExecutionOutput;
  image: (mimeType: string, data: string, caption?: string) => ToolExecutionOutput;
  parts: (
    content: ToolResultPart[],
    options?: { isError?: boolean; metadata?: Record<string, unknown> }
  ) => ToolExecutionOutput;
}

export const toolResult: ToolResultHelpers = {
  text(text, metadata) {
    return { content: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) };
  },
  json(data, metadata) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], ...(metadata ? { metadata } : {}) };
  },
  error(message, metadata) {
    return { content: [{ type: 'text', text: message }], isError: true, ...(metadata ? { metadata } : {}) };
  },
  image(mimeType, data, caption) {
    const content: ToolResultPart[] = [];
    if (caption) {
      content.push({ type: 'text', text: caption });
    }
    content.push({ type: 'image', mimeType, data });
    return { content };
  },
  parts(content, options) {
    return {
      content,
      ...(options?.isError ? { isError: true } : {}),
      ...(options?.metadata ? { metadata: options.metadata } : {}),
    };
  },
};

export interface DefineToolOptions<TSchema extends z.ZodTypeAny, TState = any> {
  name: string;
  description: string;
  schema: TSchema;
  /** 暴露层级与编目元数据（默认 visibility 为 'direct'，若接入延迟目录可设 'deferred'）。 */
  catalog?: ToolCatalogMeta;
  /** 是否需要人工审批（支持动态函数判断）。 */
  requiresApproval?: boolean | ((input: z.infer<TSchema>, ctx: ToolContext<TState>) => boolean | Promise<boolean>);
  /** 是否允许记入会话自动放行白名单，默认 true。 */
  allowSessionAutoApprove?: boolean;
  /** 是否为只读业务工具；与并发声明独立，未声明时按可写处理。 */
  readOnly?: boolean;
  /** 是否可同批并发；实际调度还要求只读且免审批。 */
  concurrencySafe?: boolean;
  /** 串行只读交互工具。输入期限由宿主管理，执行时可调用 ctx.waitForUserInput。 */
  userInput?: boolean;
  timeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputChars?: number;
  resolveExecution?: ToolDefinition<z.infer<TSchema>, TState>['resolveExecution'];
  /**
   * 支持返回标准 ToolExecutionOutput，或直接返回字符串 / 普通对象（SDK 自动转为 text / json 输出）。
   */
  execute: (
    input: z.infer<TSchema>,
    ctx: ToolContext<TState> & { result: ToolResultHelpers }
  ) =>
    | Promise<ToolExecutionOutput | string | Record<string, unknown>>
    | ToolExecutionOutput
    | string
    | Record<string, unknown>;
}

function isToolExecutionOutput(val: unknown): val is ToolExecutionOutput {
  return (
    typeof val === 'object' && val !== null && 'content' in val && Array.isArray((val as ToolExecutionOutput).content)
  );
}

/** 定义一个可接入 AgentRuntime / CatalogRegistry 的强类型工具。 */
export function defineTool<TSchema extends z.ZodTypeAny, TState = any>(
  options: DefineToolOptions<TSchema, TState>
): ToolDefinition<z.infer<TSchema>, TState> {
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.schema as unknown as z.ZodType<z.infer<TSchema>>,
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.requiresApproval !== undefined ? { requiresApproval: options.requiresApproval } : {}),
    ...(options.allowSessionAutoApprove !== undefined
      ? { allowSessionAutoApprove: options.allowSessionAutoApprove }
      : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.concurrencySafe !== undefined ? { concurrencySafe: options.concurrencySafe } : {}),
    ...(options.userInput ? { userInput: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxTimeoutMs !== undefined ? { maxTimeoutMs: options.maxTimeoutMs } : {}),
    ...(options.maxOutputChars !== undefined ? { maxOutputChars: options.maxOutputChars } : {}),
    ...(options.resolveExecution ? { resolveExecution: options.resolveExecution } : {}),
    async execute(input, ctx) {
      const output = await options.execute(input, { ...ctx, result: toolResult });
      if (typeof output === 'string') {
        return toolResult.text(output);
      }
      if (isToolExecutionOutput(output)) {
        return output;
      }
      return toolResult.json(output);
    },
  };
}
