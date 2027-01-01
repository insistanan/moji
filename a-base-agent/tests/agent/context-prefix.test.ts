import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { ModelAdapter } from '#agent/model/adapter.ts';
import type { InternalMessage, ModelRequest } from '#agent/protocol/types.ts';
import {
  captureContextMeasurement,
  estimateBranchTokens,
  estimateCommittedContext,
  estimateModelContext,
  estimateModelRequestTokens,
} from '#agent/runtime/context/context-window.ts';
import { isEphemeralMessage } from '#agent/runtime/context/ephemeral-messages.ts';

const adapter: ModelAdapter = {
  protocol: 'chat',
  stream() {
    assert.fail('No request expected');
  },
};

/** 改造前的完整前缀摘要算法，仅作为测试对照，不参与生产。 */
function legacyPrefixHash(request: ModelRequest, messages: InternalMessage[]): string {
  const content = messages
    .filter((message) => !isEphemeralMessage(message))
    .map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content.map((block) => {
        if (block.type === 'image' && block.blobId) {
          return { type: block.type, mimeType: block.mimeType, blobId: block.blobId };
        }
        if (block.type === 'tool_result') {
          return {
            ...block,
            content: block.content.map((part) =>
              part.type === 'image' && part.blobId
                ? { type: part.type, mimeType: part.mimeType, blobId: part.blobId }
                : part
            ),
          };
        }
        return block;
      }),
    }));
  return createHash('sha256')
    .update(
      JSON.stringify({
        system: request.systemPrompts,
        tools: request.tools,
        reasoningEffort: request.reasoningEffort,
        outputSchema: request.outputSchema,
        providerOptions: request.providerOptions,
        messages: content,
      })
    )
    .digest('hex');
}

function message(id: string, role: InternalMessage['role'], content: InternalMessage['content']): InternalMessage {
  return { id, parentId: null, sessionId: 'baseline', role, content, createdAt: 1 };
}

test('估算复用线性前缀摘要，与完整摘要算法在候选、临时尾部与失配场景下一致 @guardrail', () => {
  const user = message('u1', 'user', [
    { type: 'text', text: '请查询订单' },
    { type: 'image', mimeType: 'image/png', blobId: 'a'.repeat(64) },
  ]);
  const assistantCall = message('a1', 'assistant', [
    { type: 'tool_call', id: 'call-1', name: 'lookup', input: { key: 'order' } },
  ]);
  const toolResult = message('t1', 'tool', [
    {
      type: 'tool_result',
      toolCallId: 'call-1',
      toolName: 'lookup',
      isError: false,
      content: [
        { type: 'text', text: '订单已发货' },
        { type: 'image', mimeType: 'image/png', blobId: 'b'.repeat(64) },
      ],
    },
  ]);
  const base: ModelRequest = {
    model: 'test-model',
    reasoningEffort: 'off',
    systemPrompts: [{ text: '你是客服' }],
    tools: [{ name: 'lookup', description: '查询', inputJsonSchema: { type: 'object' } }],
    messages: [],
  };
  const firstMeasurement = captureContextMeasurement(
    { ...base, messages: [user, assistantCall, toolResult] },
    adapter,
    'route'
  );
  assert.equal(
    firstMeasurement.prefixHash,
    legacyPrefixHash({ ...base, messages: [user, assistantCall, toolResult] }, [user, assistantCall, toolResult])
  );
  const measured = {
    ...message('a2', 'assistant', [{ type: 'text', text: '已查询' }]),
    model: base.model,
    protocol: adapter.protocol,
    usage: { inputTokens: 120, outputTokens: 20 },
    contextMeasurement: firstMeasurement,
  };
  const ephemeral = message('ephemeral-tail', 'user', [{ type: 'text', text: '临时资料' }]);
  const follow = message('u2', 'user', [{ type: 'text', text: '继续' }]);

  // 最近命中：前缀摘要与完整算法一致，增量只计后续消息与临时尾部。
  const hitRequest: ModelRequest = {
    ...base,
    messages: [user, assistantCall, toolResult, measured, ephemeral, follow],
  };
  const hit = estimateModelContext(hitRequest, adapter, 'route');
  assert.equal(hit.measuredTokens, 140);
  assert.equal(hit.estimatedTokens, estimateBranchTokens([ephemeral, follow]));
  assert.equal(hit.measurementMessageId, 'a2');
  assert.equal(hit.tokens, 140 + estimateBranchTokens([ephemeral, follow]));
  assert.equal(firstMeasurement.prefixHash, legacyPrefixHash(hitRequest, [user, assistantCall, toolResult]));

  // 前缀改动、路由变化与无候选都回退到全量估算。
  const changedPrefix: ModelRequest = {
    ...hitRequest,
    messages: [
      { ...user, content: [{ type: 'text', text: '改过的输入' }] },
      assistantCall,
      toolResult,
      measured,
      follow,
    ],
  };
  for (const missed of [
    changedPrefix,
    { ...hitRequest, model: 'other-model' },
    { ...hitRequest, messages: [user, follow, measured] },
  ]) {
    const estimate = estimateModelContext(missed, adapter, 'route');
    assert.equal(estimate.measuredTokens, 0);
    assert.equal(estimate.tokens, estimateModelRequestTokens(missed));
  }
  assert.equal(estimateModelContext(hitRequest, adapter, 'other-route').measuredTokens, 0);

  // 空前缀、全失配与多候选仍选择最近的有效测量点。
  const secondMeasurement = captureContextMeasurement(
    { ...base, messages: [user, assistantCall, toolResult, measured, follow] },
    adapter,
    'route'
  );
  const secondMeasured = {
    ...message('a3', 'assistant', [{ type: 'text', text: '继续答复' }]),
    model: base.model,
    protocol: adapter.protocol,
    usage: { inputTokens: 200, outputTokens: 10 },
    contextMeasurement: secondMeasurement,
  };
  const multiRequest: ModelRequest = {
    ...base,
    messages: [user, assistantCall, toolResult, measured, follow, secondMeasured, ephemeral],
  };
  const multi = estimateModelContext(multiRequest, adapter, 'route');
  assert.equal(multi.measuredTokens, 210);
  assert.equal(multi.measurementMessageId, 'a3');
  assert.equal(multi.estimatedTokens, estimateBranchTokens([ephemeral]));
  assert.equal(
    estimateModelContext({ ...base, messages: [] }, adapter, 'route').tokens,
    estimateModelRequestTokens({ ...base, messages: [] })
  );
});

test('失配时按历史摘要选最近有效点，排除异常、零用量和异路由，保留空前缀与参考消息', () => {
  const request: ModelRequest = { model: 'local', systemPrompts: [], tools: [], messages: [] };
  function append(id: string) {
    const current = message(id, 'assistant', [{ type: 'text', text: id }]);
    current.usage = { inputTokens: 8, outputTokens: 2 };
    current.protocol = 'chat';
    const measurement = captureContextMeasurement(request, adapter, 'local');
    assert.equal(measurement.prefixHash, legacyPrefixHash(request, request.messages));
    current.contextMeasurement = JSON.parse(JSON.stringify(measurement));
    request.messages.push(current);
    return current;
  }
  const first = append('empty');
  request.messages.push(message('ephemeral-ignore', 'user', [{ type: 'text', text: 'ignored' }]), {
    ...message('r', 'user', [{ type: 'text', text: 'reference' }]),
    reference: { source: 'test' },
  });
  const valid = append('valid');
  append('spike').contextMeasurement!.imageUsageSpike = true;
  append('zero').usage = { inputTokens: 0, outputTokens: 0 };
  append('other').contextMeasurement!.route = 'other';
  const last = append('miss');
  last.contextMeasurement!.prefixHash = 'mismatch';
  const result = estimateModelContext(request, adapter, 'local');
  assert.equal(result.measurementMessageId, valid.id);
  assert.equal(result.tokens, 10 + estimateBranchTokens(request.messages.slice(4)));
  request.messages[2].content = [{ type: 'text', text: 'edited' }];
  assert.equal(estimateModelContext(request, adapter, 'local').measurementMessageId, first.id);
  first.contextMeasurement!.imageUsageSpike = true;
  assert.equal(estimateModelContext(request, adapter, 'local').tokens, estimateModelRequestTokens(request));
});

test('刚提交的用量与完整回放一致，异常或零用量回退到较早的测量点', () => {
  const user = message('u', 'user', [{ type: 'text', text: 'hello' }]);
  const request: ModelRequest = { model: 'test', systemPrompts: [], tools: [], messages: [user] };
  const previous = message('prior', 'assistant', [{ type: 'text', text: 'prior' }]);
  previous.contextMeasurement = captureContextMeasurement(request, adapter);
  previous.usage = { inputTokens: 15, outputTokens: 2 };
  request.messages.push(previous, message('ephemeral-end', 'user', [{ type: 'text', text: 'tail' }]));
  const current = message('current', 'assistant', [{ type: 'text', text: 'answer' }]);
  const measurement = captureContextMeasurement(request, adapter);
  for (const scenario of ['valid', 'zero', 'spike']) {
    current.contextMeasurement = { ...measurement, imageUsageSpike: scenario === 'spike' };
    current.usage = scenario === 'zero' ? { inputTokens: 0, outputTokens: 0 } : { inputTokens: 60, outputTokens: 4 };
    const replay = estimateModelContext({ ...request, messages: [user, previous, current] }, adapter);
    assert.equal(replay.measurementMessageId, scenario === 'valid' ? current.id : previous.id);
    assert.deepEqual(estimateCommittedContext(request, current, adapter), replay);
  }
});
