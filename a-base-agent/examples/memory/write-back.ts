import { isUserInputMessage, type AgentKernelExtensionContext } from '#agent/index.ts';

/** 宿主按订阅者、租户、会话隔离进度。写入前重新检查授权，过滤敏感内容并按 messageId 幂等处理。 */
export interface InputSink {
  loadCursor(sessionId: string): Promise<number>;
  saveCursor(sessionId: string, cursor: number): Promise<void>;
  writeIfAllowed(input: { sessionId: string; messageId: string; text: string }, signal: AbortSignal): Promise<void>;
}

/** 由宿主的后台工作线程串行调用。只消费已成功运行的真实输入，主对话无需等待。 */
export async function syncCompletedInputs(
  ctx: Pick<AgentKernelExtensionContext, 'queryEvents' | 'sessions'>,
  sessionId: string,
  sink: InputSink,
  signal: AbortSignal
) {
  let after = await sink.loadCursor(sessionId);
  for (;;) {
    signal.throwIfAborted();
    const page = await ctx.queryEvents({ sessionId, after, types: ['run_finished'] });
    if (!page.events.length) {
      return;
    }
    const completed = new Set<string>();
    for (const event of page.events) {
      if (event.type === 'run_finished' && event.status === 'completed') {
        completed.add(event.runId);
      }
    }
    const branch = await ctx.sessions.getActiveBranch(sessionId);
    for (const message of branch) {
      if (!message.runId || !completed.has(message.runId) || !isUserInputMessage(message)) {
        continue;
      }
      const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
      if (text.trim()) {
        signal.throwIfAborted();
        await sink.writeIfAllowed({ sessionId, messageId: message.id, text }, signal);
      }
    }
    // 任一写入失败则保留上一页游标。重试会再次提交本页已处理的消息，外部服务须识别相同幂等键。
    signal.throwIfAborted();
    await sink.saveCursor(sessionId, page.nextCursor);
    if (!page.hasMore) {
      return;
    }
    after = page.nextCursor;
  }
}
