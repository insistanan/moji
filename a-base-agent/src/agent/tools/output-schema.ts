/**
 * Zod -> StructuredOutputSchema 转换辅助函数。
 * 剥离 $schema 元字段并默认开启 strict，供跨协议结构化输出直接使用。
 */
import { z } from 'zod';
import type { StructuredOutputSchema } from '#agent/protocol/types.ts';
import { validateOutputSchemaDefinition } from '#agent/runtime/guards/structured-output.ts';

export function zodOutputSchema(
  name: string,
  schema: z.ZodTypeAny,
  options: { description?: string; strict?: boolean } = {}
): StructuredOutputSchema {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _ignored, ...jsonSchema } = raw;
  const result: StructuredOutputSchema = {
    name,
    schema: jsonSchema,
    ...(options.description !== undefined ? { description: options.description } : {}),
    strict: options.strict ?? true,
  };
  const err = validateOutputSchemaDefinition(result);
  if (err) {
    throw new Error(err);
  }
  return result;
}
