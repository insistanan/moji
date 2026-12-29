import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { repositoryConformance, type RepositoryFixture } from '#tests/repository-conformance.ts';

for (const storage of ['memory', 'file'] as const) {
  test(`Repository Conformance: SQLite ${storage}`, async (t) => {
    await repositoryConformance(t, () => {
      const dir = storage !== 'memory' ? mkdtempSync(join(tmpdir(), 'repository-conformance-')) : undefined;
      const path = dir ? join(dir, 'sessions.db') : ':memory:';
      let repo = new SqliteSessionRepository<{ counter: number }>(path);
      const fixture: RepositoryFixture = {
        repo,
        rejectEventWrites() {
          // biome-ignore lint/complexity/useLiteralKeys: 仅适配器故障注入接触数据库；共享合规用例不依赖 SQL。
          repo['db'].exec(
            "CREATE TRIGGER reject_event BEFORE INSERT ON session_events BEGIN SELECT RAISE(ABORT, 'event rejected'); END"
          );
        },
        allowEventWrites() {
          // biome-ignore lint/complexity/useLiteralKeys: 同上，故障注入只位于 SQLite 夹具。
          repo['db'].exec('DROP TRIGGER reject_event');
        },
        executionStatus(runId, callId) {
          // biome-ignore lint/complexity/useLiteralKeys: 测试读取登记状态，不向公共 API 暴露数据库。
          const row = repo['db']
            .prepare('SELECT status FROM tool_executions WHERE run_id = ? AND tool_call_id = ?')
            .get(runId, callId);
          return row ? String(row.status) : null;
        },
        ...(storage !== 'memory'
          ? {
              async reopen() {
                await repo.close();
                repo = new SqliteSessionRepository<{ counter: number }>(path);
                return repo;
              },
            }
          : {}),
        async dispose() {
          await repo.close();
          if (dir) {
            rmSync(dir, { recursive: true, force: true });
          }
        },
      };
      return fixture;
    });
  });
}
