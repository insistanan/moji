/**
 * MCP 工具输入 Schema 编译（JSON Schema -> Zod）与工具返回结果映射。
 */
import { z } from 'zod';
import type { ToolExecutionOutput, ToolResultPart } from '#agent/protocol/types.ts';
import type { McpCallToolResult } from './types.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 将 MCP 工具的 JSON Schema 编译为可供底座校验与再导出为模型 ToolSpec 的 Zod Schema。
 * 不合法或不受支持的 Schema 显式抛错，不静默放宽为 z.any()。
 */
export function compileMcpToolInputSchema(
  toolName: string,
  inputSchema?: Record<string, unknown>
): z.ZodType<Record<string, unknown>> {
  if (!inputSchema || Object.keys(inputSchema).length === 0) {
    return z.object({});
  }
  if (!isPlainRecord(inputSchema)) {
    throw new Error(`MCP 工具 "${toolName}" 的 inputSchema 必须是对象`);
  }
  const { $schema: _ignoredSchema, ...rest } = inputSchema;
  const normalized: Record<string, unknown> = {
    type: 'object',
    ...rest,
  };
  if (normalized.type !== 'object') {
    throw new Error(`MCP 工具 "${toolName}" 的顶层 inputSchema.type 必须是 "object"`);
  }
  if (normalized.properties === undefined) {
    normalized.properties = {};
  }

  try {
    const compiled = z.fromJSONSchema(normalized);
    // 验通反向导出，确保后续发往四套模型适配器时不会在运行期炸裂。
    z.toJSONSchema(compiled);
    return compiled as unknown as z.ZodType<Record<string, unknown>>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`MCP 工具 "${toolName}" 的 inputSchema 无法编译为底座 Zod Schema：${detail}`);
  }
}

/** 将 MCP tools/call 返回内容映射为底座标准 ToolExecutionOutput。 */
export function convertMcpCallResult(result: McpCallToolResult): ToolExecutionOutput {
  const parts: ToolResultPart[] = [];
  for (const item of result.content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
      continue;
    }
    if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      parts.push({ type: 'image', mimeType: item.mimeType, data: item.data });
      continue;
    }
    if (item.type === 'resource' && isPlainRecord(item.resource)) {
      const resource = item.resource as { uri?: string; mimeType?: string; text?: string; blob?: string };
      if (typeof resource.text === 'string') {
        parts.push({
          type: 'text',
          text: resource.uri ? `[resource: ${resource.uri}]\n${resource.text}` : resource.text,
        });
      } else {
        parts.push({
          type: 'text',
          text: `[resource: ${resource.uri ?? 'unknown'}${resource.mimeType ? ` (${resource.mimeType})` : ''}]`,
        });
      }
      continue;
    }
    parts.push({ type: 'text', text: JSON.stringify(item) });
  }

  if (parts.length === 0) {
    const fallback = result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '';
    parts.push({ type: 'text', text: fallback });
  }

  return {
    content: parts,
    ...(result.isError ? { isError: true } : {}),
    ...(result.structuredContent !== undefined ? { metadata: { structuredContent: result.structuredContent } } : {}),
  };
}
