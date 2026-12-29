import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { AgentService } from '#agent/application/service/agent-service.ts';
import { ChatAdapter } from '#agent/model/adapters/chat-adapter.ts';
import { GeminiAdapter } from '#agent/model/adapters/gemini-adapter.ts';
import { MessagesAdapter } from '#agent/model/adapters/messages-adapter.ts';
import { ResponsesAdapter } from '#agent/model/adapters/responses-adapter.ts';
import type { InternalMessage, ModelRequest } from '#agent/protocol/types.ts';
import {
  externalizeContentBlocks,
  hydrateMessagesForModel,
  projectImagesForModel,
} from '#agent/runtime/context/message-media.ts';
import { ModelImages } from '#agent/runtime/context/model-images.ts';
import { BlobStore } from '#agent/storage/blob-store.ts';
import { SqliteSessionRepository } from '#agent/storage/sqlite/repository.ts';

const base = { id: 'u', sessionId: 'pictures', parentId: null, createdAt: 1 };

async function png(width: number, height: number) {
  const data = await sharp({ create: { width, height, channels: 3, background: 'white' } })
    .png()
    .toBuffer();
  return { type: 'image' as const, mimeType: 'image/png', data: data.toString('base64') };
}

test('All four protocols receive only a model-sized tool image and the display reference; storage retains the original', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'image-projection-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = new BlobStore(folder);
  const original = await png(3072, 1024);
  const message: InternalMessage = {
    ...base,
    role: 'tool',
    content: externalizeContentBlocks(
      [
        {
          type: 'tool_result',
          toolName: 'display',
          toolCallId: 'display',
          isError: false,
          content: [
            { type: 'text', text: 'seed-image:asset-1234567890abcdef' },
            { ...original, displayOnly: true },
          ],
        },
        {
          type: 'tool_result',
          toolName: 'read',
          toolCallId: 'read',
          isError: false,
          content: [original],
        },
      ],
      store
    ),
  };
  assert.doesNotMatch(JSON.stringify(message), /"data":/);
  const projected = await projectImagesForModel([message], { images: new ModelImages(store) });
  const messages = hydrateMessagesForModel(projected, store);
  const read = messages[0].content[1];
  assert.ok(read.type === 'tool_result');
  const copy = read.content[0];
  assert.ok(copy.type === 'image' && copy.data);
  const meta = await sharp(Buffer.from(copy.data, 'base64')).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [1536, 512, 'jpeg']);
  const result = message.content[1];
  assert.ok(result.type === 'tool_result');
  const picture = result.content[0];
  assert.ok(picture.type === 'image');
  assert.equal(store.readBase64(picture.blobId!), original.data);
  for (const payload of [
    new ChatAdapter().toChatMessages([], messages),
    new GeminiAdapter().toGeminiContents(messages),
    new MessagesAdapter().toMessages(messages),
    new ResponsesAdapter().toResponsesInput(messages),
  ]) {
    const wire = JSON.stringify(payload);
    assert.match(wire, /seed-image:asset-1234567890abcdef/);
    assert.ok(!wire.includes(original.data));
    assert.equal(wire.split(copy.data).length, 2);
  }
  const disabled = await projectImagesForModel([message], { imageInput: false });
  assert.doesNotMatch(JSON.stringify(disabled), /blobId/);
  assert.match(JSON.stringify(disabled), /禁用图片输入/);
});

test('Display-only, disabled, failed and stale pictures never need their original bytes', async () => {
  const missing = { type: 'image' as const, mimeType: 'image/png', blobId: 'missing' };
  const user: InternalMessage = { ...base, role: 'user', content: [missing] };
  const later: InternalMessage = { ...user, id: 'later', content: [{ type: 'text', text: 'next' }] };
  const tool: InternalMessage = {
    ...base,
    id: 'tool',
    role: 'tool',
    content: [
      {
        type: 'tool_result',
        toolName: 'ref',
        toolCallId: 'a',
        isError: false,
        content: [{ ...missing, displayOnly: true }],
      },
      { type: 'tool_result', toolName: 'read', toolCallId: 'b', isError: true, content: [missing] },
    ],
  };
  const history = await projectImagesForModel([user, later, { ...later, id: 'latest' }, tool], {});
  assert.doesNotMatch(JSON.stringify(history), /missing/);
  const disabled = await projectImagesForModel([user], { imageInput: false });
  assert.doesNotMatch(JSON.stringify(disabled), /missing/);
  await assert.rejects(projectImagesForModel([user], {}), /Image blob unavailable/);
  const [previous, current] = await projectImagesForModel([user, later], {});
  assert.match(JSON.stringify(previous.content), /历史图片已缺失或损坏/);
  assert.deepEqual(current, later);
  assert.equal(user.content[0].type, 'image');
  const storageFailure = new Error('store offline');
  const images = new ModelImages({
    readBase64() {
      throw storageFailure;
    },
    saveBase64() {
      throw storageFailure;
    },
  });
  await assert.rejects(projectImagesForModel([user, later], { images }), storageFailure);
});

test('请求钩子保留未改动图片的内容地址，替换字节后按新图重新计算预算', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'image-hooks-'));
  const store = new BlobStore(folder);
  const repo = new SqliteSessionRepository<Record<string, never>>(':memory:');
  const original = await png(32, 32);
  const larger = await png(256, 256);
  const requests: ModelRequest[] = [];
  const service = new AgentService({
    repo,
    blobStore: store,
    createInitialState: () => ({}),
    runtime: { tools: [], buildSystemPrompts: () => [], contextPolicy: { maxImageTokens: 86 } },
    hooks: {
      beforeModelRequest({ request }) {
        const picture = request.messages.flatMap((msg) => msg.content).find((part) => part.type === 'image');
        assert.ok(picture?.type === 'image' && picture.data === original.data);
        if (requests.length) {
          picture.data = larger.data;
        }
      },
    },
    resolveModel: () => ({
      model: 'vision',
      reasoningEffort: 'off',
      adapter: {
        protocol: 'chat',
        async *stream(request) {
          requests.push(request);
          yield { type: 'text_delta', delta: 'answer' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } };
        },
      },
    }),
  });
  t.after(async () => {
    await service.close();
    await repo.close();
    rmSync(folder, { recursive: true, force: true });
  });
  for (const id of ['unchanged', 'changed']) {
    await repo.ensureSession(id, {});
    const run = await service.startRun(id, { input: 'inspect', attachments: [original] });
    assert.equal((await run.completion).status, 'completed');
  }
  const sent = requests[0].messages.flatMap((msg) => msg.content).find((part) => part.type === 'image');
  assert.ok(sent?.type === 'image' && sent.blobId);
  assert.equal(store.readBase64(sent.blobId), original.data);
  assert.match(JSON.stringify(requests[1].messages), /超出本次图片预算/);
  assert.ok(!JSON.stringify(requests[1].messages).includes(larger.data));
});

test('Ten 1536px images fit; count, bytes and visual tokens each limit older images', async () => {
  const image = await png(1536, 1536);
  const upload: InternalMessage = { ...base, role: 'user', content: Array.from({ length: 10 }, () => image) };
  const old: InternalMessage = {
    ...base,
    id: 'old',
    role: 'user',
    content: [{ type: 'image', mimeType: 'image/png', blobId: 'missing' }],
  };
  const tail: InternalMessage = {
    ...base,
    id: 'ephemeral-notes',
    role: 'user',
    content: [{ type: 'text', text: 'notes' }],
  };
  const projected = await projectImagesForModel([old, upload, tail], {});
  assert.equal(projected[0].content[0].type, 'text');
  assert.equal(projected[1].content.filter((part) => part.type === 'image').length, 10);
  const size = Buffer.byteLength(image.data, 'base64');
  for (const policy of [{ maxImages: 1 }, { maxImageBytes: size }, { maxImageTokens: 2389 }]) {
    const [only] = await projectImagesForModel([upload], { policy });
    assert.equal(only.content.filter((part) => part.type === 'image').length, 1);
    assert.equal(only.content.at(-1)?.type, 'image');
  }
  assert.equal(upload.content[0].type, 'image');
});

test('Extreme input stays in accounting but is not used to replay images or trigger the next compaction', async (t) => {
  const repo = new SqliteSessionRepository<Record<string, never>>(':memory:');
  const requests: ModelRequest[] = [];
  const service = new AgentService({
    repo,
    createInitialState: () => ({}),
    runtime: { tools: [], buildSystemPrompts: () => [] },
    autoCompact: { enabled: true },
    resolveModel: () => ({
      model: 'vision',
      reasoningEffort: 'off',
      contextWindow: 200000,
      cacheIdentity: 'stable',
      adapter: {
        protocol: 'messages',
        async *stream(request) {
          requests.push(request);
          yield { type: 'text_delta', delta: 'answer' };
          yield {
            type: 'done',
            stopReason: 'end_turn',
            usage: { inputTokens: requests.length === 1 ? 730907 : 500, outputTokens: 10 },
          };
        },
      },
    }),
  });
  t.after(async () => {
    await service.close();
    await repo.close();
  });
  await repo.ensureSession(base.sessionId, {});
  const fresh = await png(32, 32);
  for (const image of [await png(2048, 1024), fresh]) {
    const run = await service.startRun(base.sessionId, { input: 'inspect', attachments: [image] });
    assert.equal((await run.completion).status, 'completed');
    const snapshot = await service.getSessionState(base.sessionId);
    assert.equal(snapshot.imageReplayStoppedAt, requests.length === 1 ? snapshot.activeBranch.at(-1)?.id : undefined);
  }
  const history = await repo.getActiveBranchMessages(base.sessionId);
  assert.equal(requests.length, 2);
  const first = requests[0].messages.flatMap((message) => message.content).find((block) => block.type === 'image');
  assert.ok(first?.type === 'image' && first.data);
  assert.equal(first.width, 1536);
  assert.equal(history[1].usage?.inputTokens, 730907);
  assert.equal(history[1].contextMeasurement?.imageUsageSpike, true);
  assert.equal(history[1].contextMeasurement?.imageBytes, Buffer.byteLength(first.data, 'base64'));
  assert.ok(!JSON.stringify(requests[1]).includes(first.data));
  assert.ok(JSON.stringify(requests[1]).includes(fresh.data));
  const legacy = { ...history[1], contextMeasurement: undefined };
  const replay = await projectImagesForModel([history[0], legacy], { contextWindow: 200000 });
  assert.equal(
    replay[0].content.some((part) => part.type === 'image'),
    false
  );
});
