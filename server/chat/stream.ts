import type { Response } from 'express';
import type { SessionState } from '@agent/host.ts';
import type { Page, PageEvent } from '@shared/chat/events.ts';
import type { Service } from '../agent.ts';
import { openEvents } from '../http/events.ts';
import type { MessageState } from './messageState.ts';
import { parts } from './parts.ts';

function page(
  s: SessionState,
  access: Page['access'],
  documents: MessageState['documents'],
  exportCard?: (sessionId: string, runId: string, toolCallId: string) => import('@shared/export/protocol.ts').ExportCard | undefined
): Page {
  const p = s.pendingApproval;
  const { result, images } = parts(s.activeBranch, documents.handle, exportCard, s.session.id);
  return {
    id: s.session.id,
    access,
    leafId: s.session.activeLeafId,
    parts: result,
    run: s.activeRunId,
    text: s.streamingDraft?.text ?? '',
    tool: s.streamingDraft?.activeTools.find((t) => t.status === 'running')?.name,
    pending: p?.toolName === 'read' || p?.toolName === 'export_html' ? null : p && {
      runId: p.runId,
      toolCallId: p.toolCallId,
      toolName: p.toolName,
      sourceImage: p.toolName === 'image_edit' ? images.get(String(p.input.imageId)) : undefined,
      summary: String(p.input.prompt ?? p.input.url ?? p.input.query ?? ''),
    },
  };
}

// 只在会话状态变化和重连时读取分支。逐字输出走增量，不重复查询历史。
export function stream(
  service: Service,
  messages: MessageState,
  id: string,
  res: Response,
  write = openEvents<PageEvent>(res),
  exportCard?: (sessionId: string, runId: string, toolCallId: string) => import('@shared/export/protocol.ts').ExportCard | undefined,
  onSubscribe?: (id: string, refresh: () => void) => () => void
) {
  let stopped = false;
  const closed = () => stopped || res.destroyed;
  let dirty = false;
  let loading = false;
  let version = 0;
  const refresh = async () => {
    dirty = true;
    if (loading) return;
    loading = true;
    try {
      while (dirty && !closed()) {
        dirty = false;
        const before = version;
        const state = await service.getSessionState(id);
        if (dirty || closed()) continue;
        const snapshot = page(state, messages.access(id), messages.documents, exportCard);
        snapshot.recovery = messages.recovery(id, state.session.activeLeafId);
        const lastId = state.activeBranch.at(-1)?.runId;
        if (!snapshot.run && lastId) {
          const { run } = await service.getRunState(lastId);
          if (run.status === 'failed') snapshot.error = run.error?.message ?? '这次回复未完成，请重试。';
        }
        if (!dirty && !closed()) write({ page: snapshot });
        if (before !== version) dirty = true;
      }
    } catch (error) {
      console.error('读取对话失败', error);
      if (!closed()) {
        write({ error: '无法读取此对话' });
        // 多个对话共用连接，单个快照失败不关闭其他窗口。
      }
    } finally {
      loading = false;
    }
  };
  const unsubscribe = service.events.onAny((event) => {
    if (event.sessionId !== id || closed()) return;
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
    if (session === id && !closed()) void refresh();
  });
  const stopExport = onSubscribe?.(id, () => {
    if (!closed()) void refresh();
  });
  function stop() {
    stopped = true;
    res.off('close', stop);
    unsubscribe();
    stopAccess();
    stopExport?.();
  }
  res.once('close', stop);
  void refresh();
  return stop;
}
