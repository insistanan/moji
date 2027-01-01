import { useEffect, useRef, useState } from 'react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import type { ExportScope } from '@shared/export/protocol.ts';
import { api, describe } from '../api/index.ts';
import { useDialog } from '../ui/useDialog.ts';

// 从对话或选区进入 AI 设计网页：先用当前模型整理一份可编辑的要点提案，再进入选材工作台。
// 关闭本面板会中止尚未完成的提案请求；已进入工作台后的生成任务不受面板开关影响。

type Props = {
  sessionId: string;
  chat?: ChatChoice;
  settings?: Settings;
  scope: ExportScope;
  scopeLabel: string;
  onClose: () => void;
  onOpenStudio: (id: string) => void;
};

export function ExportPrepare({ sessionId, chat, settings, scope, scopeLabel, onClose, onOpenStudio }: Props) {
  const ref = useDialog();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const alive = useRef(true);
  const selectedChat = chat ?? settings?.chat;

  async function run() {
    if (!selectedChat) {
      setError('未连接对话模型，请先在设置中选择模型。');
      setLoading(false);
      return;
    }
    if (
      scope.kind === 'selection' &&
      (scope.entries.length > 24 ||
        scope.entries.some((entry) => entry.text.length > 30000 || entry.images.length > 24))
    ) {
      setError('一次最多选择 24 项，每项最多 3 万字、24 张图片。请减少选材后重试。');
      setLoading(false);
      return;
    }
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const summary = await api.exportPrepare({ sessionId, chat: selectedChat, scope }, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      if (summary.state === 'awaiting_selection') onOpenStudio(summary.id);
      else setError('提案没有进入待确认状态，请重试。');
    } catch (e) {
      if (alive.current && !controller.signal.aborted) setError(describe(e));
    } finally {
      if (alive.current && controllerRef.current === controller) setLoading(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    void run();
    return () => {
      alive.current = false;
      controllerRef.current?.abort();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="export-sheet ai-prepare"
      aria-label="AI 设计网页"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <section className="sheet">
        <button className="icon close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
        <h2>AI 设计网页</h2>
        <p className="ai-scope">{scopeLabel}</p>
        {error && (
          <p role="alert" className="ai-error">
            {error}
            <button type="button" disabled={loading} onClick={() => void run()}>
              重试
            </button>
          </p>
        )}
        {loading && (
          <div className="page-loading" role="status">
            正在读材料、提炼要点…
          </div>
        )}
      </section>
    </dialog>
  );
}
