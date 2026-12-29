import { buildModesRoster } from '#agent/prompts/governance/modes.ts';
/**
 * 通用模式注册表与权限裁决（ModeRegistry）：
 * - 不硬编码任何业务模式枚举，外部宿主可注册任意数量与名称的 ModeDefinition；
 * - 实现第 4.4 节三道硬闸门：检索过滤、执行拦截与审批严格优先级：
 *   Mode 硬禁止 > Mode 审批覆写 > 工具自身 requiresApproval > 会话白名单；
 * - 参考预设由 examples/shared/modes.ts 提供，注册表不定义宿主模式。
 */
import type { ModeDefinition, ModeSource } from '#agent/protocol/types.ts';

export class ModeRegistry {
  private modes = new Map<string, ModeDefinition>();
  private sources = new Map<string, ModeSource>();
  private defaultModeId: string | null = null;

  constructor(initialModes: ModeDefinition[] = [], defaultModeId?: string) {
    for (const mode of initialModes) {
      if (this.modes.has(mode.id)) {
        throw new Error(`重复的模式 ID：${mode.id}`);
      }
      this.register(mode, mode.id === defaultModeId);
    }
    if (defaultModeId) {
      this.setDefaultModeId(defaultModeId);
    }
  }

  register(mode: ModeDefinition, setAsDefault = false, source: ModeSource = 'host'): void {
    this.modes.set(mode.id, cloneMode(mode));
    this.sources.set(mode.id, source);
    if (setAsDefault || this.defaultModeId === null) {
      this.defaultModeId = mode.id;
    }
  }

  unregister(modeId: string): boolean {
    const removed = this.modes.delete(modeId);
    if (removed) {
      this.sources.delete(modeId);
    }
    if (removed && this.defaultModeId === modeId) {
      const first = this.modes.keys().next();
      this.defaultModeId = first.done ? null : first.value;
    }
    return removed;
  }

  has(modeId: string): boolean {
    return this.modes.has(modeId);
  }

  get(modeId: string): ModeDefinition | undefined {
    return this.modes.get(modeId);
  }

  getSource(modeId: string): ModeSource | undefined {
    return this.sources.get(modeId);
  }

  /** 读取已注册模式；历史分支或固定配置引用缺失模式时明确失败。 */
  require(modeId: string): ModeDefinition {
    const mode = this.modes.get(modeId);
    if (!mode) {
      throw new Error(`历史或固定模式 "${modeId}" 不存在，无法恢复治理状态`);
    }
    return mode;
  }

  getDefaultModeId(): string | null {
    return this.defaultModeId;
  }

  setDefaultModeId(modeId: string): void {
    if (!this.modes.has(modeId)) {
      throw new Error(`Cannot set unknown default mode: ${modeId}`);
    }
    this.defaultModeId = modeId;
  }

  list(): ModeDefinition[] {
    return Array.from(this.modes.values());
  }

  /** 返回只读克隆，防止公共调用方修改内部注册表。 */
  listReadonly(): ReadonlyArray<Readonly<ModeDefinition>> {
    return this.list().map(cloneMode);
  }

  /** 返回单个模式的只读克隆。 */
  getReadonly(modeId: string): Readonly<ModeDefinition> | undefined {
    const mode = this.modes.get(modeId);
    return mode ? cloneMode(mode) : undefined;
  }

  /**
   * 生成冻结在第 1 层系统提示词中的轻量模式清单；
   * 若模式数量超过 inlineLimit（默认 8），则切换为紧凑检索提示，由 catalog_search(kind: 'mode') 发现。
   */
  buildStaticRosterPrompt(inlineLimit = 8): string {
    return buildModesRoster(this.list(), this.defaultModeId ?? undefined, inlineLimit);
  }
}

/** 克隆配置数据，函数策略仅在进程内保留引用。 */
function cloneMode(mode: ModeDefinition): ModeDefinition {
  const { approvalPolicy, ...data } = mode;
  return {
    ...structuredClone(data),
    ...(approvalPolicy
      ? {
          approvalPolicy:
            approvalPolicy.mode === 'custom'
              ? { mode: 'custom' as const, resolve: approvalPolicy.resolve }
              : structuredClone(approvalPolicy),
        }
      : {}),
  };
}

export {
  evaluateModeToolAccess,
  resolveModeToolApproval,
} from './mode-policy.ts';
export type { ModeToolAccessCheck } from './mode-policy.ts';
