import type { Response } from 'express';
import type { SessionState } from '../../a-base-agent/src/agent/index.ts';
import type { Page, PageEvent } from '../../shared/contracts.ts';
import type { Service } from '../agent.ts';
import { openEvents } from '../http/events.ts';
import type { MessageState } from './messageState.ts';
import { parts } from './parts.ts';

function page(s: SessionState, access: Page['access']): Page {
  const p = s.pendingApproval;
  const { result, images } = parts(s.activeBranch);
  return {
    id: s.session.id,
    access,
    leafId: s.session.activeLeafId,
    parts: result,
    run: s.activeRunId,
    text: s.streamingDraft?.text ?? '',
    tool: s.streamingDraft?.activeTools.find((t) => t.status === 'running')?.name,
    pending: p && {
      runId: p.runId,
      toolCallId: p.toolCallId,
      toolName: p.toolName,
      sourceImage: p.toolName === 'image_edit' ? images.get(String(p.input.imageId)) : undefined,
      summary: String(p.input.prompt ?? p.input.url ?? p.input.query ?? ''),
    },
  };
}

// 只在会话状态变化和重连时读取分支。逐字输出走增量，不重复查询历史。
export function stream(service: Service, messages: MessageState, id: string, res: Response) {
  const write = openEvents<PageEvent>(res);
  let dirty = false;
  let loading = false;
  let version = 0;
  const refresh = async () => {
    dirty = true;
    if (loading) return;
    loading = true;
    try {
      while (dirty && !res.destroyed) {
        dirty = false;
        const before = version;
        const state = await service.getSessionState(id);
        if (dirty || res.destroyed) continue;
        const snapshot = page(state, messages.access(id));
        snapshot.recovery = messages.recovery(id, state.session.activeLeafId);
        const lastId = state.activeBranch.at(-1)?.runId;
        if (!snapshot.run && lastId) {
          const { run } = await service.getRunState(lastId);
          if (run.status === 'failed') snapshot.error = run.error?.message ?? '这次回复未完成，请重试。';
        }
        if (!dirty && !res.destroyed) write({ page: snapshot });
        if (before !== version) dirty = true;
      }
    } catch (error) {
      console.error('读取对话失败', error);
      if (!res.destroyed) {
        write({ error: '无法读取此对话' });
        res.end();
      }
    } finally {
      loading = false;
    }
  };
  const unsubscribe = service.events.onAny((event) => {
    if (event.sessionId !== id || res.destroyed) return;
    if (event.type === 'model_stream') {
      if (event.event.type !== 'text_delta') return;
      version++;
      if (!loading) write({ delta: event.event.delta });
    } else if (
      [
        'branch_switched',
        'message_committed',
        'run_started',
        'run_finished',
        'tool_approval_requested',
        'tool_approval_resolved',
        'tool_started',
        'tool_finished',
        'model_retry',
        'turn_started',
      ].includes(event.type)
    )
      void refresh();
  });
  const stopAccess = messages.onAccessChange((session) => {
    if (session === id && !res.destroyed) void refresh();
  });
  res.once('close', () => {
    unsubscribe();
    stopAccess();
  });
  void refresh();
}
