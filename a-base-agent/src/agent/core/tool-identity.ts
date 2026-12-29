import type { ToolDefinition } from '#agent/protocol/types.ts';

const targets = new WeakMap<object, object>();

/** 治理代理包装执行函数，但可用性检查仍以注册时的定义为准。 */
export function wrapTool<T extends object>(target: T, wrapper: T): T {
  targets.set(wrapper, target);
  return wrapper;
}

export function getToolIdentity<TState>(tool: ToolDefinition<any, TState>): object {
  return targets.get(tool) ?? tool;
}
