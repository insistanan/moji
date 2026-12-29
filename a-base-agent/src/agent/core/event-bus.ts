/**
 * 类型化事件总线：运行时、AgentService 与各监听器之间的进程内通知机制。
 * 分发是同步的，并隔离监听器异常；分发过程中再次 emit 的事件会排队，待当前事件分发完成后按顺序投递。
 */
/** 事件监听器：可以同步执行，也可以返回 Promise；异步错误由总线捕获并记录。 */
type Listener<T> = (event: T) => void | Promise<void>;

/** 只读订阅视图（仅 on 与 onAny），用于向宿主暴露订阅能力而不暴露 emit。 */
export type EventSource<TEvent extends { type: string }> = Pick<TypedEventBus<TEvent>, 'on' | 'onAny'>;

/** 按事件类型分发的泛型总线，同时支持订阅全部事件。 */
export class TypedEventBus<TEvent extends { type: string }> {
  // 按事件类型索引的监听器集合
  private listeners = new Map<TEvent['type'], Set<Listener<any>>>();
  // 订阅全部事件的监听器
  private wildcardListeners = new Set<Listener<TEvent>>();
  // 重入队列：分发期间新产生的事件在此排队
  private queue: TEvent[] = [];
  // 分发中标记：为 true 时 emit 只入队，由外层循环统一处理
  private dispatching = false;

  /** 订阅指定类型的事件，返回取消订阅的函数。 */
  on<K extends TEvent['type']>(type: K, listener: Listener<Extract<TEvent, { type: K }>>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  /** 订阅全部事件，返回取消订阅的函数。 */
  onAny(listener: Listener<TEvent>): () => void {
    this.wildcardListeners.add(listener);
    return () => {
      this.wildcardListeners.delete(listener);
    };
  }

  /** 发布事件：未在分发中则立即同步分发，否则入队，保证事件顺序且不递归分发。 */
  emit(event: TEvent): void {
    this.queue.push(event);
    if (this.dispatching) {
      return;
    }
    this.dispatching = true;
    try {
      while (this.queue.length) {
        const next = this.queue.shift()!;
        // 遍历前复制监听器快照：本轮分发中新增的监听器不会收到当前事件
        for (const listener of [...(this.listeners.get(next.type) ?? [])]) {
          this.safeInvoke(listener, next);
        }
        for (const listener of [...this.wildcardListeners]) {
          this.safeInvoke(listener, next);
        }
      }
    } finally {
      this.dispatching = false;
    }
  }

  /** 执行单个监听器：同步异常与异步拒绝都只记录日志，不影响其他监听器与发布方。 */
  private safeInvoke(fn: Listener<any>, event: TEvent): void {
    try {
      const result = fn(event);
      if (result) {
        void Promise.resolve(result).catch((err) => {
          console.error(`[EventBus] Async listener error on "${event.type}":`, err);
        });
      }
    } catch (err) {
      console.error(`[EventBus] Sync listener error on "${event.type}":`, err);
    }
  }
}
