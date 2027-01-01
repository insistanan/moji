import type { CreateModeRequest } from '#agent/protocol/types.ts';

/** 自定义模式的最小存储契约；保存失败必须抛错，管理层提交后才同步内存。 */
export interface ModeStore {
  list(): CreateModeRequest[];
  save(modes: CreateModeRequest[]): void;
}
