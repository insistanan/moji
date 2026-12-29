import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ModeStore } from '#agent/governance/modes/mode-store.ts';
import { modeSchema } from '#agent/governance/modes/mode-config-schema.ts';
import type { CreateModeRequest } from '#agent/protocol/types.ts';
import { writeJsonConfig } from './write-config.ts';

const schema = z
  .strictObject({ modes: z.array(modeSchema) })
  .refine((value) => new Set(value.modes.map((mode) => mode.id)).size === value.modes.length, '自定义模式 ID 重复');
/** 默认文件实现由服务入口选择；读取失败不重建或覆盖存量文件。 */
export class JsonModeStore implements ModeStore {
  readonly filePath: string;
  constructor(filePath = './config/modes.json') {
    this.filePath = filePath;
  }
  list(): CreateModeRequest[] {
    if (!existsSync(this.filePath)) {
      return [];
    }
    const raw = readFileSync(this.filePath, 'utf8');
    try {
      return schema.parse(JSON.parse(raw)).modes;
    } catch (error) {
      throw new Error('自定义模式配置文件无效，未修改原文件', { cause: error });
    }
  }
  save(modes: CreateModeRequest[]): void {
    const data = schema.parse({ modes });
    writeJsonConfig(this.filePath, data);
  }
}
