/**
 * 可选受控工具输出回查工具（tool_output_read）：
 * 允许模型按 (artifactId, offset, limit) 分段读取被 Output Offloading 外置到 BlobStore 的超长工具输出，
 * 严格校验内容寻址 ID 与单次读取上限，防止路径穿越和二次撑爆上下文。
 */
import { z } from 'zod';
import type { ToolDefinition, ToolVisibility } from '#agent/protocol/types.ts';
import type { BlobStore } from '#agent/storage/blob-store.ts';
import { isValidTextArtifactId } from '#agent/storage/media-codec.ts';
import { defineTool, toolResult } from './define-tool.ts';

export interface ToolOutputReadOptions {
  /** 单次读取默认字符数，默认 4000。 */
  defaultLimit?: number;
  /** 单次读取硬上限，默认 12000（不超过 BlobStore 上限 24000）。 */
  maxLimit?: number;
  /** 在编目中的暴露方式，默认 'direct'。 */
  visibility?: ToolVisibility;
}

/** 创建读取外置工具输出 Artifact 的只读工具。 */
export function createToolOutputReadTool<TState = unknown>(
  blobStore: BlobStore,
  options: ToolOutputReadOptions = {}
): ToolDefinition<any, TState> {
  const maxLimit = Math.min(options.maxLimit ?? 12_000, 24_000);
  const defaultLimit = Math.min(options.defaultLimit ?? 4_000, maxLimit);
  if (!Number.isSafeInteger(maxLimit) || !Number.isSafeInteger(defaultLimit) || defaultLimit < 1) {
    throw new Error('工具输出读取上限和默认长度必须是正整数');
  }

  return defineTool({
    name: 'tool_output_read',
    description:
      '按字符偏移量分段读取被截断外置的超长工具输出 Artifact。传入截断提示中的 artifactId，指定 offset 与 limit 获取对应片段。',
    schema: z.object({
      artifactId: z.string().min(1).describe('截断提示中给出的外置文本句柄（64位十六进制哈希 + .txt）'),
      offset: z.number().int().min(0).optional().describe('起始字符偏移量，默认 0'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(maxLimit)
        .optional()
        .describe(`本次最多读取字符数，默认 ${defaultLimit}，最大 ${maxLimit}`),
    }),
    readOnly: true,
    concurrencySafe: true,
    requiresApproval: false,
    catalog: {
      visibility: options.visibility ?? 'direct',
      tags: ['tool', 'output', 'artifact', 'read'],
    },
    execute(input) {
      if (!isValidTextArtifactId(input.artifactId)) {
        return toolResult.error(`非法的 artifactId 格式：${input.artifactId}`);
      }
      const slice = blobStore.readTextSlice(input.artifactId, {
        offset: input.offset ?? 0,
        limit: input.limit ?? defaultLimit,
        maxLimit,
      });
      if (!slice) {
        return toolResult.error(`未找到对应的外置输出 Artifact：${input.artifactId}`);
      }
      const header = `[artifact=${slice.artifactId} range=${slice.offset}..${slice.nextOffset}/${slice.totalChars} hasMore=${slice.hasMore}]`;
      return toolResult.text(`${header}\n${slice.text}`, {
        artifactId: slice.artifactId,
        offset: slice.offset,
        length: slice.length,
        totalChars: slice.totalChars,
        hasMore: slice.hasMore,
        nextOffset: slice.nextOffset,
      });
    },
  });
}
