import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { BlobStore, SqliteSessionRepository } from '#agent/index.ts';
import { closeHttpServer, startHttpServer } from '#tests/agent-fixtures.ts';
import { registerMessageImages, uploadAliases } from '../../hosts/go-app/sidecar/message-images.ts';
import { buildHostEnvironmentPrompt } from '../../hosts/go-app/sidecar/prompts.ts';

test('图片须属于会话的活动路径，工具错误不计入图片序号', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'seed-media-'));
  const repo = new SqliteSessionRepository(':memory:');
  const store = new BlobStore(dir);
  const app = express();
  registerMessageImages(app, repo, store);
  const { server, address } = await startHttpServer(app);
  t.after(async () => {
    await closeHttpServer(server);
    await repo.close();
    await rm(dir, { recursive: true });
  });
  const read = (path: string) => fetch(`http://127.0.0.1:${address.port}/api/sessions/${path}`);
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const image = { type: 'image' as const, mimeType: 'image/png', data };
  const saved = store.saveBase64(image.mimeType, image.data);
  const base = { sessionId: 'one', createdAt: Date.now() };
  await repo.ensureSession('one', {});
  await repo.ensureSession('two', {});
  await repo.appendMessage({ ...base, id: 'input', role: 'user', content: [image] });
  await repo.appendMessage({
    ...base,
    id: 'ref',
    role: 'user',
    reference: { source: 'notes' },
    content: [{ type: 'text', text: '参考' }],
  });
  const branch = await repo.getActiveBranchMessages('one');
  assert.deepEqual(uploadAliases(branch), ['upload-1']);
  assert.deepEqual(uploadAliases(branch, { runId: 'next-run', count: 0 }), []);
  assert.deepEqual(uploadAliases(branch, { runId: 'next-run', count: 2 }), ['upload-1', 'upload-2']);
  await repo.appendMessage({
    ...base,
    id: 'result',
    role: 'tool',
    content: [
      { type: 'tool_result', toolName: 'workspace_image', toolCallId: 'a', isError: true, content: [image] },
      {
        type: 'tool_result',
        toolName: 'workspace_image',
        toolCallId: 'b',
        isError: false,
        content: [{ type: 'image', mimeType: image.mimeType, blobId: saved.blobId }],
      },
    ],
  });
  for (const id of ['input', 'result']) {
    const response = await read(`one/messages/${id}/images/1`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), data);
  }
  assert.equal((await read('two/messages/input/images/1')).status, 404);
  assert.equal((await read('one/messages/result/images/2')).status, 404);
  await repo.switchBranchLeaf('one', 'input');
  assert.equal((await read('one/messages/result/images/1')).status, 404);
  await repo.appendMessage({ ...base, id: 'next', role: 'user', content: [{ type: 'text', text: '下一题' }] });
  assert.deepEqual(uploadAliases(await repo.getActiveBranchMessages('one')), []);
});

test('仅开启格式引导的纯 Web 运行收到卡片与可用图片标识', () => {
  const host = {
    workspaceDir: '.',
    os: 'windows',
    arch: 'amd64',
    defaultShell: 'pwsh',
    availableShells: [],
    encoding: 'UTF-8',
  };
  const web = { ...host, webOnly: true };
  const aliases = uploadAliases([], { runId: 'run', count: 10 });
  assert.equal(aliases.at(-1), 'upload-10');
  const prompt = buildHostEnvironmentPrompt(web, true, aliases);
  assert.match(prompt, /workspace_image_ref/);
  assert.match(prompt, /upload-10/);
  assert.match(prompt, /upload-1/);
  assert.match(prompt, /choices/);
  assert.doesNotMatch(buildHostEnvironmentPrompt(web, false, ['upload-1']), /seed-view|mermaid|upload-1/);
  assert.doesNotMatch(buildHostEnvironmentPrompt(host, true, ['upload-1']), /seed-view|mermaid|upload-1/);
});
