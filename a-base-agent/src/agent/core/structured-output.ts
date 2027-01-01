import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { StructuredOutputSchema } from '#agent/protocol/types.ts';

// 只按声明对象复用编译结果；不同请求可使用相同 $id，不共享宿主定义的引用。
const validators = new WeakMap<object, ValidateFunction>();
function compile(schema: Record<string, unknown>) {
  const cached = validators.get(schema);
  if (cached) {
    return cached;
  }
  const ajv = new Ajv2020({ strictTypes: false, strictTuples: false, ownProperties: true, validateFormats: false });
  const validate = ajv.compile(schema);
  if ('$async' in validate && validate.$async) {
    throw new Error('不支持异步 Schema');
  }
  validators.set(schema, validate);
  return validate;
}

/** 在运行产生任何消息或工具调用之前拒绝无效声明。 */
export function validateOutputSchemaDefinition(outputSchema: StructuredOutputSchema): string | null {
  if (!outputSchema || typeof outputSchema.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(outputSchema.name)) {
    return 'outputSchema.name 须为 1~64 位字母、数字、下划线或短横线';
  }
  const { schema, description, strict } = outputSchema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !Object.keys(schema).length) {
    return 'outputSchema.schema 必须是非空 JSON Schema 对象';
  }
  if (description !== undefined && typeof description !== 'string') {
    return 'outputSchema.description 必须是字符串';
  }
  if (strict !== undefined && typeof strict !== 'boolean') {
    return 'outputSchema.strict 必须是布尔值';
  }
  try {
    compile(schema);
    return null;
  } catch (error) {
    return `outputSchema.schema 无效：${error instanceof Error ? error.message : String(error)}`;
  }
}

export function validateStructuredOutputText(text: string, outputSchema: StructuredOutputSchema) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false as const,
      error: `结构化输出 "${outputSchema.name}" 并非合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const validate = compile(outputSchema.schema);
  if (validate(value)) {
    return { ok: true as const, value };
  }
  const violation = validate.errors![0];
  return {
    ok: false as const,
    error: `结构化输出 "${outputSchema.name}" 校验失败：${violation.instancePath || '/'} ${violation.message}`,
  };
}
