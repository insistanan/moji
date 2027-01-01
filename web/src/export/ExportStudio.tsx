import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import type { ExportCard, ExportRecord } from '@shared/export/protocol.ts';
import { api, describe } from '../api/index.ts';
import { useDialog } from '../ui/useDialog.ts';
import './studio.css';

import { SelectionView } from './SelectionView.tsx';
import { PreviewView } from './PreviewView.tsx';
// 作品工作台：选材确认 → 真实阶段 → 可交互预览 → 本地修改 / 局部重做 → 下载单文件 HTML。
// 预览使用独立沙箱（只允许脚本，不同源），外壳负责标题、落款、尺寸、依据与下载；不热改作品 DOM。

type Props = {
  exportId: string;
  sessionId: string;
  chat?: ChatChoice;
  settings?: Settings;
  onClose: () => void;
  onBackToText?: () => void;
};

const stageLabel: Record<string, string> = {
  proposal: '整理选材',
  designing: '设计页面',
  preparing_assets: '处理图片',
  validating: '检查版面',
  delivering: '整理交付',
};

const stateLabel: Record<string, string> = {
  draft: '草稿',
  awaiting_selection: '待选择',
  designing: '设计页面',
  preparing_assets: '处理图片',
  ready_to_preview: '待检查',
  ready: '已编译',
  failed: '未完成',
  cancelled: '已取消',
  stale: '来源失效',
};

function useStudioRecord(exportId: string, sessionId: string) {
  const [record, setRecord] = useState<ExportRecord>();
  const [loadError, setLoadError] = useState('');
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    try {
      const { record: next } = await api.exportRecord(exportId);
      if (next.sessionId !== sessionId) throw new Error('作品不属于当前对话。');
      if (latest.current !== request) return;
      setRecord(next);
      setLoadError('');
      return next;
    } catch (e) {
      if (latest.current !== request) return;
      setRecord(undefined);
      setLoadError(describe(e));
      return undefined;
    }
  }, [exportId, sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 卡片事件与轮询都只拉取状态，不重跑模型；断开后重连只取状态。
  useEffect(() => {
    const source = api.exportEvents(sessionId);
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { id?: string; card?: ExportCard };
        if (data.id === exportId) void refresh();
      } catch (e) {
        setLoadError(describe(e));
      }
    };
    return () => source.close();
  }, [sessionId, exportId, refresh]);

  const working = record && ['designing', 'preparing_assets'].includes(record.state);
  useEffect(() => {
    if (!working) return;
    const timer = window.setTimeout(() => void refresh(), 1600);
    return () => window.clearTimeout(timer);
  }, [working, record, refresh]);
  return { record, working, loadError, refresh };
}
function studioView(
  record: ExportRecord | undefined,
  working: boolean | undefined,
  view: 'auto' | 'select' | 'preview'
) {
  const version = record?.currentVersion ?? null;
  const spec = record && version ? record.specs[String(version)] : undefined;
  const proposal = record?.proposal?.data;
  const showSelect =
    !!record && !working && (view === 'select' || !spec || (view === 'auto' && record.state === 'awaiting_selection'));
  const showPreview = !!record && !!spec && !working && !showSelect;
  return { version, spec, proposal, showSelect, showPreview };
}
export function ExportStudio({ exportId, sessionId, chat, settings, onClose, onBackToText }: Props) {
  const dialogRef = useDialog();
  const { record, working, loadError, refresh } = useStudioRecord(exportId, sessionId);
  const [view, setView] = useState<'auto' | 'select' | 'preview'>('auto');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const activeChat = chat ?? record?.chat ?? settings?.chat;

  const { version, spec, proposal, showSelect, showPreview } = studioView(record, working, view);
  function studioTitle() {
    return (
      <div className="ai-studio-title">
        <small>{stateLabel[record?.state ?? ''] ?? '加载中'}</small>
        <strong>{spec?.title ?? proposal?.direction?.slice(0, 40) ?? 'AI 设计网页'}</strong>
      </div>
    );
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="ai-studio"
      aria-label="AI 设计网页"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <section className="ai-studio-sheet">
        <header className="ai-studio-head">
          {studioTitle()}
          <div className="ai-studio-head-actions">
            {spec && !working && (
              <button
                type="button"
                className="ai-ghost"
                disabled={!!busy}
                onClick={() => setView(showSelect ? 'preview' : 'select')}
              >
                {showSelect ? '返回作品' : '返回选材'}
              </button>
            )}
            <button type="button" className="icon" aria-label="收起" title="收起面板，生成会继续" onClick={onClose}>
              <X />
            </button>
          </div>
        </header>
        {loadError && (
          <div className="ai-pad" role="alert">
            {loadError}
            <button type="button" onClick={() => void refresh()}>
              重试
            </button>
          </div>
        )}
        {!record && !loadError && (
          <div className="ai-pad page-loading" role="status">
            正在读取导出…
          </div>
        )}
        {record && showSelect && (
          <SelectionView
            record={record}
            chat={activeChat}
            busy={busy}
            notice={notice}
            error={actionError || record.error?.message || ''}
            hasVersion={!!spec}
            onBusy={setBusy}
            onNotice={setNotice}
            onError={setActionError}
            onPreview={() => setView('preview')}
            onRefresh={refresh}
            onClose={onClose}
          />
        )}
        {record && !showSelect && !showPreview && (
          <ProgressView record={record} onRefresh={refresh} onError={setActionError} error={actionError} />
        )}
        {record && showPreview && spec && version && (
          <PreviewView
            key={record.id + ':' + version}
            record={record}
            spec={spec}
            version={version}
            chat={activeChat}
            busy={busy}
            error={actionError}
            onBusy={setBusy}
            onError={setActionError}
            onRefresh={refresh}
            onBackToText={onBackToText}
          />
        )}
      </section>
    </dialog>,
    document.body
  );
}

// ---------------- 真实阶段 ----------------
function ProgressView({
  record,
  onRefresh,
  onError,
  error,
}: {
  record: ExportRecord;
  onRefresh: () => Promise<ExportRecord | undefined>;
  onError: (value: string) => void;
  error: string;
}) {
  const failing = record.state === 'failed' || record.state === 'stale';
  const cancelled = record.state === 'cancelled';
  const stages = ['designing', 'validating', 'preparing_assets'];
  const reached = stages.indexOf(record.stage ?? '');
  async function cancel() {
    try {
      await api.exportCancel(record.id);
      await onRefresh();
    } catch (e) {
      onError(describe(e));
    }
  }
  if (failing || cancelled) {
    return (
      <div className="ai-pad ai-progress">
        <h3>{cancelled ? '已取消这次生成' : (record.error?.message ?? '这次生成未完成')}</h3>
        {!cancelled && record.error?.details?.length ? (
          <ul className="ai-error-list">
            {record.error.details.map((detail, index) => (
              <li key={index}>{detail}</li>
            ))}
          </ul>
        ) : null}
        <p>
          {record.versions.length
            ? '上一有效版本仍然保留，可以返回作品查看或重新发起修改。'
            : '选材已保留，可以返回选材重新生成，或改用原文 HTML 导出。'}
        </p>
        {error && <p className="ai-error">{error}</p>}
      </div>
    );
  }
  return (
    <div className="ai-pad ai-progress">
      <ol className="ai-stages">
        {stages.map((stage, index) => (
          <li key={stage} data-state={index < reached ? 'done' : index === reached ? 'current' : 'todo'}>
            <span className="ai-stage-dot">{index < reached ? <Check /> : index + 1}</span>
            {stageLabel[stage]}
          </li>
        ))}
      </ol>
      <p className="ai-progress-note">
        正在按你确认的材料设计页面，完成后会在这里显示可交互的预览。可以收起面板，生成会继续。
      </p>
      {error && (
        <p className="ai-error" role="alert">
          {error}
        </p>
      )}
      <div className="ai-progress-actions">
        <button type="button" className="ai-ghost ai-danger" onClick={() => void cancel()}>
          停止任务
        </button>
      </div>
    </div>
  );
}
