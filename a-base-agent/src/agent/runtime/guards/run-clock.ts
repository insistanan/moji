/** 累计实际工作时间。等待人工输入时暂停，取消信号仍由调用方独立传递。 */
export class RunClock {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private startedAt = performance.now();
  private paused = false;
  private stopped = false;

  constructor(
    private readonly limitMs: number,
    private spentMs = 0,
    private readonly onWaiting?: (waiting: boolean) => void
  ) {
    this.arm();
  }

  get signal(): AbortSignal | undefined {
    return this.limitMs > 0 ? this.controller.signal : undefined;
  }

  get elapsedMs(): number {
    return this.spentMs + (this.paused ? 0 : performance.now() - this.startedAt);
  }

  /** 审批和提问均串行调度，同一运行最多有一个等待者。 */
  async waitForUser<T>(wait: () => Promise<T>): Promise<T> {
    if (this.paused) {
      throw new Error('A run is already waiting for user input');
    }
    this.setWaiting(true);
    try {
      this.controller.signal.throwIfAborted();
      return await wait();
    } finally {
      this.setWaiting(false);
    }
  }

  setWaiting(waiting: boolean): void {
    if (this.stopped || this.paused === waiting || this.controller.signal.aborted) {
      return;
    }
    if (waiting) {
      // 同步工作可能已耗尽预算，计时器尚未来得及执行。
      const elapsed = this.elapsedMs;
      if (this.limitMs > 0 && elapsed >= this.limitMs) {
        this.expire();
        return;
      }
      this.spentMs = elapsed;
      this.paused = true;
      clearTimeout(this.timer);
    } else {
      this.startedAt = performance.now();
      this.paused = false;
      this.arm();
    }
    this.onWaiting?.(waiting);
  }

  cleanup(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private expire(): void {
    this.controller.abort(new DOMException(`Run exceeded ${this.limitMs}ms`, 'TimeoutError'));
  }

  private arm(): void {
    if (!Number.isFinite(this.limitMs) || this.limitMs <= 0) {
      return;
    }
    if (this.spentMs >= this.limitMs) {
      this.expire();
      return;
    }
    // 新建的时钟最早在下一次定时器回调中到期，调用方有机会先绑定取消处理。
    const remaining = Math.max(1, Math.ceil(this.limitMs - this.elapsedMs));
    this.timer =
      remaining > 2_147_483_647
        ? setTimeout(() => this.arm(), 2_147_483_647)
        : setTimeout(() => this.expire(), remaining);
  }
}
