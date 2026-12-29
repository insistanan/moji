import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 在同目录写入后原子替换，失败时清理本次产生的临时文件。 */
export function writeJsonConfig(filePath: string, data: unknown): void {
  const content = JSON.stringify(data, null, 2) + '\n';
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, filePath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], '配置写入失败，且无法清理临时文件', { cause: error });
    }
    throw error;
  }
}
