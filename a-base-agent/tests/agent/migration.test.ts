import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BlobStore, FallbackBlobStore, createAgentKernel } from '#agent/index.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';
import { MigratingRepository } from '#agent/storage/migrating-repository.ts';

test('渐进迁移：合并游标、拓扑、并发惰性搬迁、重启与退场', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-move-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = { kind: 'sqlite' as const, path: join(dir, 'new.db') },
    legacyStorage = { kind: 'sqlite' as const, path: join(dir, 'old.db') };
  const old = new SqliteSessionRepository(legacyStorage.path);
  for (const id of ['a', 'b', 'c']) {
    const session = await old.ensureSession(id, { id });
    await old.appendSessionEvent(id, { type: 'session_created', sessionId: id, session });
  }
  for (const [id, parentId, createdAt] of [
    ['root', null, 5],
    ['active', 'root', 2],
    ['side', 'root', 3],
  ] as const) {
    await old.appendMessage({
      sessionId: 'a',
      id,
      parentId,
      createdAt,
      role: 'user',
      content: [{ type: 'text', text: id }],
      ...(id === 'root' ? { reference: { source: 'legacy', key: 'root:v1' } } : {}),
    });
  }
  await old.switchBranchLeaf('a', 'active');
  await old.saveImportedSkill({
    definition: { name: 'moved', description: 's', instructions: 'i' },
    createdAt: 1,
    updatedAt: 1,
  });
  await old.close();
  const cfg = { models: [], storage, legacyStorage, migration: { intervalMs: 0, cursorGap: 50 } };
  const kernel = await createAgentKernel(cfg);
  try {
    assert.equal(kernel.migration?.progress().remaining, 3);
    const created = await kernel.service.createSession('new', 'd');
    assert.equal(created.id, 'd');
    assert.equal((await kernel.service.listSessions()).length, 4);
    assert.deepEqual(
      (await kernel.service.getEventsAfter(0)).map((e) => e.cursor),
      [1, 2, 3, 54]
    );
    await Promise.all([kernel.service.getSnapshot('a'), kernel.service.getSessionState('a')]);
    const migratedRoot = (await kernel.service.getSessionHistory('a')).allMessages.find(
      (message) => message.id === 'root'
    );
    assert.deepEqual(migratedRoot?.reference, {
      source: 'legacy',
      key: 'root:v1',
    });
    assert.deepEqual(kernel.migration?.progress(), { remaining: 2, migrated: 1, failed: 0 });
    await kernel.service.deleteSession('a');
    assert.deepEqual(
      (await kernel.service.getEventsAfter(0, 2)).map((e) => e.cursor),
      [2, 3]
    );
  } finally {
    await kernel.close();
  }
  const again = await createAgentKernel(cfg);
  try {
    assert.equal(again.migration?.progress().remaining, 2);
    await assert.rejects(again.service.getSnapshot('a'), { code: 'SESSION_NOT_FOUND' });
    while (await again.migration!.migrateNext()) {}
    assert.equal(again.migration?.progress().remaining, 0);
  } finally {
    await again.close();
  }
  const next = new SqliteSessionRepository(storage.path);
  try {
    assert.deepEqual((await next.listSessions()).map((s) => s.id).sort(), ['b', 'c', 'd']);
    assert.equal((await next.listImportedSkills())[0].definition.name, 'moved');
    assert.deepEqual(
      (await next.getEventsAfter(0)).map((e) => e.cursor),
      [2, 3, 54, 55]
    );
  } finally {
    await next.close();
  }
});
test('拒绝游标区间冲突与迁移期间被重新写入的旧库', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-conflict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = { kind: 'sqlite' as const, path: join(dir, 'target.db') };
  const legacyStorage = { kind: 'sqlite' as const, path: join(dir, 'source.db') };
  const cfg = { models: [], storage, legacyStorage, migration: { intervalMs: 0 } };
  const populate = async (path: string, id: string) => {
    const db = new SqliteSessionRepository(path);
    try {
      const session = await db.ensureSession(id, {});
      await db.appendSessionEvent(id, { type: 'session_created', sessionId: id, session });
    } finally {
      await db.close();
    }
  };
  await populate(legacyStorage.path, 'old');
  const occupied = { kind: 'sqlite' as const, path: join(dir, 'occupied.db') };
  await populate(occupied.path, 'existing');
  await assert.rejects(createAgentKernel({ ...cfg, storage: occupied }), /cursor range already occupied/);
  const kernel = await createAgentKernel(cfg);
  await kernel.close();
  await populate(legacyStorage.path, 'late');
  await assert.rejects(createAgentKernel(cfg), /Migration source changed/);
});

test('目标库事务中途失败可重入，审批原子领取一次', async () => {
  const old = new SqliteSessionRepository(':memory:'),
    primary = new SqliteSessionRepository(':memory:');
  await old.ensureSession('old', {});
  await old.createRun('old', 'run');
  await old.appendMessage({
    id: 'assistant',
    sessionId: 'old',
    role: 'assistant',
    content: [],
    createdAt: 2,
    runId: 'run',
  });
  await old.savePendingApproval({
    sessionId: 'old',
    runId: 'run',
    assistantMessageId: 'assistant',
    toolCallId: 'save',
    toolName: 'save',
    input: {},
    allowSessionAutoApprove: false,
    createdAt: 3,
    resumeContext: { turnIndex: 0, modelSelection: {} },
  });
  const repo = await MigratingRepository.open(primary, old, { intervalMs: 0 });
  try {
    assert.equal(await repo.migrateNext(), false);
    const save = primary.importSession.bind(primary);
    primary.importSession = async (data) => save({ ...data, runs: [...data.runs, ...data.runs] });
    await assert.rejects(repo.getRun('run'), /UNIQUE/);
    assert.equal(await primary.getSession('old'), null);
    assert.equal(repo.progress().failed, 1);
    primary.importSession = save;
    const event = { type: 'tool_approval_resolved', runId: 'run', toolCallId: 'save', decision: 'approved' } as const;
    const claims = await Promise.all([repo.claimPendingApproval(event), repo.claimPendingApproval(event)]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(repo.progress().failed, 0);
    assert.equal((await primary.getRun('run'))?.status, 'running');
  } finally {
    await repo.close();
  }
});
test('图片、文本按需回填，新增内容只落新库', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-blobs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primary = new BlobStore(join(dir, 'new')),
    legacy = new BlobStore(join(dir, 'old')),
    store = new FallbackBlobStore(primary, legacy);
  const text = legacy.saveText('旧内容').artifactId;
  const image = legacy.saveBase64(
    'image/png',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRxoAAAAASUVORK5CYII='
  ).blobId;
  assert.equal(store.readTextSlice(text)?.text, '旧内容');
  assert.equal(store.readBase64(image), legacy.readBase64(image));
  assert.equal(store.readText('../wrong'), null);
  await store.flush();
  assert.equal(primary.has(image), true);
  assert.equal(primary.readText(text), '旧内容');
  assert.equal(legacy.hasText(store.saveText('new').artifactId), false);
});
