import type {
  CreateModeRequest,
  UpdateModeRequest,
  ModeDefinition,
  ModeSource,
  PublicModeDefinition,
} from '#agent/protocol/types.ts';
import type { ModeRegistry } from '#agent/governance/modes/mode-registry.ts';
import type { ModeStore } from '#agent/governance/modes/mode-store.ts';
import { modeSchema, modePatchSchema, toPublicModelSelection } from '#agent/governance/modes/mode-config-schema.ts';
import { AgentServiceError } from '#agent/application/service/service-error.ts';

/** 显式投影公共字段，宿主的函数策略和模型凭证不进入配置接口。 */
function toPublicMode(mode: ModeDefinition, source: ModeSource): PublicModeDefinition {
  const selection = mode.modelOverride;
  return structuredClone({
    id: mode.id,
    name: mode.name,
    description: mode.description,
    rolePrompt: mode.rolePrompt,
    category: mode.category,
    tags: mode.tags,
    toolPolicy: mode.toolPolicy,
    triggers: mode.triggers,
    antiTriggers: mode.antiTriggers,
    mutexGroup: mode.mutexGroup,
    conflictsWith: mode.conflictsWith,
    conditions: mode.conditions,
    priority: mode.priority,
    isDefault: mode.isDefault,
    diffSummary: mode.diffSummary,
    approvalPolicy: mode.approvalPolicy?.mode === 'custom' ? { mode: 'custom' as const } : mode.approvalPolicy,
    skillBias: mode.skillBias,
    confirmBeforeSwitch: mode.confirmBeforeSwitch,
    source,
    editable: source === 'custom',
    ...(selection ? { modelOverride: toPublicModelSelection(selection) } : {}),
  });
}

interface ModeManagerDependencies {
  registry: ModeRegistry;
  store?: ModeStore;
  assertIdle: () => void;
  isInUse: (id: string) => boolean | Promise<boolean>;
  onChanged: () => void;
}

export class ModeManager {
  private custom = new Map<string, CreateModeRequest>();
  private readonly deps: ModeManagerDependencies;

  constructor(deps: ModeManagerDependencies) {
    this.deps = deps;
    for (const input of deps.store?.list() ?? []) {
      const mode = modeSchema.parse(input);
      this.assertAvailable(mode.id);
      deps.registry.register(mode, false, 'custom');
      this.custom.set(mode.id, mode);
    }
  }
  list(): PublicModeDefinition[] {
    return this.deps.registry.list().map((mode) => toPublicMode(mode, this.deps.registry.getSource(mode.id)!));
  }
  get(id: string): PublicModeDefinition {
    const mode = this.deps.registry.get(id);
    if (!mode) {
      throw new AgentServiceError('MODE_NOT_FOUND', '模式不存在', 404);
    }
    return toPublicMode(mode, this.deps.registry.getSource(id)!);
  }
  create(input: CreateModeRequest): PublicModeDefinition {
    this.deps.assertIdle();
    const mode = modeSchema.parse(input);
    this.assertAvailable(mode.id);
    this.commitAndRegister(new Map(this.custom).set(mode.id, mode), mode);
    return this.get(mode.id);
  }
  update(id: string, input: UpdateModeRequest): PublicModeDefinition {
    this.deps.assertIdle();
    this.requireCustom(id);
    const patch = modePatchSchema.parse(input);
    const merged: Record<string, unknown> = { ...this.custom.get(id)! };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete merged[key];
      } else if (value !== undefined) {
        merged[key] = value;
      }
    }
    const mode = modeSchema.parse(merged);
    this.commitAndRegister(new Map(this.custom).set(id, mode), mode);
    return this.get(id);
  }
  private commitAndRegister(next: Map<string, CreateModeRequest>, mode: ModeDefinition): void {
    this.commit(next);
    this.deps.registry.register(mode, false, 'custom');
    this.deps.onChanged();
  }
  async delete(id: string): Promise<void> {
    this.assertDeletable(id);
    if (await this.deps.isInUse(id)) {
      throw new AgentServiceError('MODE_IN_USE', '模式仍被活动分支或子代理配置使用', 409);
    }
    // isInUse 等待期间可能有新运行开始，提交删除前重新校验配置空闲与模式身份。
    this.assertDeletable(id);
    const next = new Map(this.custom);
    next.delete(id);
    this.commit(next);
    this.deps.registry.unregister(id);
    this.deps.onChanged();
  }
  private assertDeletable(id: string): void {
    this.deps.assertIdle();
    this.requireCustom(id);
  }
  private assertAvailable(id: string): void {
    if (this.custom.has(id) || this.deps.registry.has(id)) {
      throw new AgentServiceError('MODE_EXISTS', '模式 ID 已注册', 409);
    }
  }
  private requireCustom(id: string): void {
    this.get(id);
    // 配置接口只允许修改本管理器维护的自定义模式，不以来源标签作为授权依据。
    if (!this.custom.has(id)) {
      throw new AgentServiceError('MODE_NOT_EDITABLE', '内置或宿主模式不可通过配置接口修改', 403);
    }
  }
  private commit(next: Map<string, CreateModeRequest>): void {
    if (!this.deps.store) {
      throw new AgentServiceError('MODE_STORAGE_UNAVAILABLE', '当前装配未配置自定义模式存储', 503);
    }
    this.deps.store.save(structuredClone([...next.values()]));
    this.custom = next;
  }
}
