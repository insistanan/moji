import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import type { ContentBlock } from '#agent/protocol/types.ts';

export interface LoopGuardConfig {
  enabled?: boolean;
  repeatWarnThreshold?: number;
  repeatStopThreshold?: number;
  errorStreakWarnThreshold?: number;
  errorStreakStopThreshold?: number;
}

export interface ToolObservation {
  name: string;
  input: unknown;
  result: Extract<ContentBlock, { type: 'tool_result' }>;
}

type Decision = { code: 'LOOP_DETECTED' | 'CONSECUTIVE_TOOL_ERRORS'; message: string; stop: boolean };

function fingerprint(value: unknown): string {
  const stable = inspect(value, {
    sorted: true,
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    customInspect: false,
  });
  return createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

export class LoopDetector {
  private previous = new Map<string, number>();
  private allErrors = 0;

  constructor(private readonly config: LoopGuardConfig = {}) {}

  observe(tools: ReadonlyArray<ToolObservation>): Decision | undefined {
    if (this.config.enabled === false) {
      return;
    }
    const { repeatWarnThreshold = 3, repeatStopThreshold = 5 } = this.config;
    const observations = tools.map(({ name, input, result }) => ({
      name,
      result,
      key: `${name}:${fingerprint(input)}:${result.isError ? 'err' : 'ok'}:${fingerprint(result.content)}`,
    }));
    // 同轮取得新结果说明任务仍在推进，不能让固定的辅助查询单独触发止损。
    const hasProgress = observations.some(({ key, result }) => !result.isError && !this.previous.has(key));
    const next = new Map<string, number>();
    let warning: Decision | undefined;
    for (const { name, key } of observations) {
      const count = hasProgress ? 1 : (this.previous.get(key) ?? 0) + 1;
      next.set(key, count);
      const stop = count >= repeatStopThreshold;
      if (stop || count === repeatWarnThreshold) {
        const message = `连续 ${count} 轮以相同参数调用工具 ${name} 并得到相同结果。请换一种方法、调整参数，或向用户说明受阻原因。`;
        const decision: Decision = { code: 'LOOP_DETECTED', message, stop };
        if (stop) {
          return decision;
        }
        warning ??= decision;
      }
    }
    this.previous = next;
    return this.observeErrorStreak(tools) ?? warning;
  }

  private observeErrorStreak(tools: ReadonlyArray<ToolObservation>): Decision | undefined {
    const { errorStreakWarnThreshold = 4, errorStreakStopThreshold = 6 } = this.config;
    this.allErrors = tools.length && tools.every(({ result }) => result.isError) ? this.allErrors + 1 : 0;
    const stop = this.allErrors >= errorStreakStopThreshold;
    if (stop || this.allErrors === errorStreakWarnThreshold) {
      return {
        code: 'CONSECUTIVE_TOOL_ERRORS',
        message: `连续 ${this.allErrors} 轮工具调用全部失败。请根据错误调整做法，或向用户说明需要什么帮助。`,
        stop,
      };
    }
  }
}
