import type { InternalMessage } from '#agent/protocol/types.ts';

interface BranchEntry {
  leafId: string | null;
  messages: InternalMessage[];
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/** 只缓存已提交的分支。单条消息不可变；返回新数组以免调用方改写缓存顺序。 */
export class ActiveBranchCache {
  private readonly entries = new Map<string, BranchEntry>();
  private messageCount = 0;

  constructor(
    private readonly maxSessions = 64,
    private readonly maxMessages = 20_000
  ) {}

  get(sessionId: string): InternalMessage[] | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return;
    }
    this.touch(sessionId, entry);
    return [...entry.messages];
  }

  set(sessionId: string, leafId: string | null, messages: InternalMessage[]): void {
    this.invalidate(sessionId);
    if (messages.length > this.maxMessages) {
      return;
    }
    this.entries.set(sessionId, { leafId, messages: messages.map(freeze) });
    this.messageCount += messages.length;
    this.evict();
  }

  append(sessionId: string, parentId: string | null, readMessage: () => InternalMessage): void {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return;
    }
    if (entry.leafId !== parentId) {
      this.invalidate(sessionId);
      return;
    }
    const message = freeze(readMessage());
    entry.messages.push(message);
    entry.leafId = message.id;
    this.messageCount++;
    this.touch(sessionId, entry);
    this.evict();
  }

  invalidate(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return;
    }
    this.entries.delete(sessionId);
    this.messageCount -= entry.messages.length;
  }

  clear(): void {
    this.entries.clear();
    this.messageCount = 0;
  }

  private touch(sessionId: string, entry: BranchEntry): void {
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
  }

  private evict(): void {
    while (this.entries.size > this.maxSessions || this.messageCount > this.maxMessages) {
      this.invalidate(this.entries.keys().next().value!);
    }
  }
}
