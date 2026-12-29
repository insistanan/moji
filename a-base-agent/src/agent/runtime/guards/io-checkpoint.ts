import { setTimeout } from 'node:timers/promises';

/** 同一服务的并发运行共享时间片；持续同步处理后让网络和计时器先推进。 */
export function createIoCheckpoint(sliceMs = 3): () => Promise<void> | undefined {
  let deadline = 0;
  let pause: Promise<void> | undefined;
  const checkpoint = (): Promise<void> | undefined => {
    const now = performance.now();
    if (!deadline) {
      deadline = now + sliceMs;
    }
    if (now < deadline) {
      return;
    }
    pause ??= setTimeout(0).then(() => {
      deadline = performance.now() + sliceMs;
      pause = undefined;
    });
    // 调用方恢复后须重新检查；在 Promise 的 then 中检查会让所有等待者同时获准运行。
    return pause;
  };
  return checkpoint;
}

/** 在当前同步时间片用完时让出事件循环，直到同步检查点返回 undefined 或运行被中止。 */
export async function yieldToIo(
  checkpoint: (() => Promise<void> | undefined) | undefined,
  signal?: AbortSignal
): Promise<void> {
  while (!signal?.aborted) {
    const pause = checkpoint?.();
    if (!pause) {
      return;
    }
    await pause;
  }
}
