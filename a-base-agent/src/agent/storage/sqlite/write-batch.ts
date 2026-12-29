import type { DatabaseSync } from 'node:sqlite';

interface PendingWrite {
  execute(): () => void;
  reject(error: unknown): void;
}

/** 文件库同一轮到达的运行写入共享一次 WAL 同步。等待只发生在 BEGIN 前。 */
export class SqliteWriteBatch {
  private pending: PendingWrite[] = [];
  private scheduled?: NodeJS.Immediate;
  private flushing = false;

  constructor(private readonly db: DatabaseSync) {}

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  enqueue<T>(write: () => T, onCommit?: (result: T) => void): Promise<T> {
    if (this.flushing) {
      throw new Error('Cannot enqueue SQLite write inside an active write batch');
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        execute() {
          const result = write();
          return () => {
            onCommit?.(result);
            resolve(result);
          };
        },
        reject,
      });
      this.scheduled ??= setImmediate(() => this.flush());
    });
  }

  flush(): void {
    if (this.flushing) {
      throw new Error('Cannot flush SQLite write batch re-entrantly');
    }
    if (!this.pending.length) {
      return;
    }
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    const batch = this.pending;
    this.pending = [];
    let completed: Array<() => void>;
    this.flushing = true;
    try {
      completed = transaction(this.db, () => {
        if (batch.length === 1) {
          return [batch[0].execute()];
        }
        // 单条约束冲突不能撤销其它会话；事务级故障则整批拒绝。
        return batch.map((job) => {
          this.db.exec('SAVEPOINT item');
          try {
            return job.execute();
          } catch (error) {
            this.db.exec('ROLLBACK TO item');
            return () => job.reject(error);
          } finally {
            this.db.exec('RELEASE item');
          }
        });
      });
    } catch (error) {
      for (const job of batch) {
        job.reject(error);
      }
      return;
    } finally {
      this.flushing = false;
    }
    // 事务已提交，按入队顺序同步执行提交后回调（如分支缓存更新）再兑现 Promise。
    for (const settle of completed) {
      settle();
    }
  }
}

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw error;
  }
}
