import test from 'node:test';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { MigratingRepository } from '#agent/storage/migrating-repository.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { openPostgresRepository } from '#agent/storage/postgres/repository.ts';
import type { Sql } from '#agent/storage/postgres/database.ts';
import { repositoryConformance } from './repository-conformance.ts';
import { createAgentKernel } from '#agent/index.ts';

const connectionString = process.env.AGENT_TEST_POSTGRES_URL;
if (!connectionString) {
  throw new Error('Set AGENT_TEST_POSTGRES_URL to a dedicated PostgreSQL test database');
}
const { Client } = createRequire(import.meta.url)('pg');
const control: Sql & { connect(): Promise<void>; end(): Promise<void> } = new Client({ connectionString });

test('PostgreSQL repository', async (t) => {
  await control.connect();
  t.after(() => control.end());
  const isolated = () => ({
    kind: 'postgres' as const,
    connectionString,
    schema: 'agent_test_' + randomUUID().replaceAll('-', ''),
  });
  await repositoryConformance(t, async () => {
    const options = isolated();
    const schema = options.schema;
    const open = () => openPostgresRepository<{ counter: number }>(options);
    let repo = await open();
    return {
      repo,
      async rejectEventWrites() {
        await control.query(`CREATE FUNCTION ${schema}.reject_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'event rejected'; END $$;
        CREATE TRIGGER reject_event BEFORE INSERT ON ${schema}.session_events FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_event()`);
      },
      async allowEventWrites() {
        await control.query('DROP TRIGGER reject_event ON ' + schema + '.session_events');
      },
      async executionStatus(run, call) {
        return (
          (
            await control.query<{ status: string }>(
              'SELECT status FROM ' + schema + '.tool_executions WHERE run_id=$1 AND call_id=$2',
              [run, call]
            )
          ).rows[0]?.status ?? null
        );
      },
      async reopen() {
        await repo.close();
        repo = await open();
        return repo;
      },
      async dispose() {
        await repo.close();
        await control.query('DROP SCHEMA ' + schema + ' CASCADE');
      },
    };
  });
  await t.test('SQLite → PostgreSQL → SQLite 保留消息、运行和事件序号', async () => {
    const storage = isolated();
    const sqlite = new SqliteSessionRepository(':memory:');
    await sqlite.ensureSession('s', { key: 'value' });
    await sqlite.createRun('s', 'r');
    await sqlite.commitMessageWithEvent({
      id: 'm',
      sessionId: 's',
      runId: 'r',
      role: 'user',
      reference: { source: 'migration', key: 'message:v1' },
      content: [],
      createdAt: 1,
    });
    const totalUsage = { inputTokens: 1, outputTokens: 2 };
    await sqlite.enqueueReferenceInbox({
      sessionId: 's',
      anchorMessageId: 'm',
      sourceRunId: 'r',
      maxPendingItems: 4,
      effectiveReferences: [],
      items: [
        {
          id: 'pending-pg',
          source: 'memory',
          key: 'pg:v1',
          text: '迁移往返保留的待投递资料',
          tokenCount: 30,
          createdAt: 2,
          expiresAt: 60_000,
        },
      ],
    });
    const pending = await sqlite.listPendingReferenceInbox('s', 10);
    assert.equal(pending[0]?.id, 'pending-pg');
    await sqlite.finishRun('r', 'completed', totalUsage);
    await sqlite.appendEvent('s', 'r', { type: 'run_finished', runId: 'r', status: 'completed', totalUsage });
    const forward = await MigratingRepository.open(await openPostgresRepository(storage), sqlite);
    try {
      assert.equal((await forward.getSession('s'))?.activeLeafId, 'm');
      assert.deepEqual((await forward.getActiveBranchMessages('s'))[0]?.reference, {
        source: 'migration',
        key: 'message:v1',
      });
      assert.deepEqual(
        (await forward.getSessionEvents('s')).map((e) => e.seq),
        [1, 2]
      );
      // 待投递收件箱与分支代次一起迁移，接收顺序与有效期不变。
      assert.deepEqual(await forward.listPendingReferenceInbox('s', 10), pending);
    } finally {
      await forward.close();
    }
    const back = await MigratingRepository.open(
      new SqliteSessionRepository(':memory:'),
      await openPostgresRepository(storage)
    );
    try {
      assert.equal(await back.migrateNext(), true);
      assert.equal((await back.getRun('r'))?.status, 'completed');
      assert.deepEqual(await back.listPendingReferenceInbox('s', 10), pending);
      assert.deepEqual((await back.getActiveBranchMessages('s'))[0]?.reference, {
        source: 'migration',
        key: 'message:v1',
      });
      assert.deepEqual(
        (await back.getEventsAfter(0)).map((e) => e.cursor),
        [1, 2]
      );
    } finally {
      await back.close();
      await control.query('DROP SCHEMA ' + storage.schema + ' CASCADE');
    }
  });
  await t.test('内核按配置装配、独占与释放 PostgreSQL 仓储', async () => {
    const storage = isolated();
    const kernel = await createAgentKernel({ models: [], storage });
    try {
      await kernel.service.createSession('postgres', 'pg');
      await assert.rejects(openPostgresRepository(storage), /already open/);
    } finally {
      await kernel.close();
    }
    const repo = await openPostgresRepository(storage);
    try {
      assert.equal((await repo.getSession('pg'))?.title, 'postgres');
    } finally {
      await repo.close();
      await control.query('DROP SCHEMA ' + storage.schema + ' CASCADE');
    }
  });
});
