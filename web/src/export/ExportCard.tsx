import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Eye, Sparkles } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import type { ExportSummary } from '@shared/export/protocol.ts';
import { visualClueLabels } from '@shared/visual/visuals.ts';
import { LazyStudio } from './LazyStudio.tsx';
// 对话中的轻量导出卡片：展示待选要点、真实阶段与入口；点击后才加载作品编辑代码（ExportStudio）。
// 卡片不执行作品脚本，也不在聊天窗口里渲染作品。

type Props = {
  sessionId: string;
  card: ExportSummary;
  chat?: ChatChoice;
  settings?: Settings;
  onOpenTextExport?: () => void;
};

function stateLabel(card: ExportSummary) {
  const progress =
    card.state === 'designing'
      ? card.stage === 'preparing_assets'
        ? '正在处理图片…'
        : card.stage === 'validating'
          ? '正在检查版面…'
          : '正在设计页面…'
      : card.state === 'preparing_assets'
        ? '正在处理图片…'
        : '';
  return (
    progress ||
    (card.state === 'awaiting_selection'
      ? '待确认要点'
      : card.state === 'ready_to_preview' || card.state === 'ready'
        ? '作品已就绪'
        : card.state === 'failed'
          ? '未完成'
          : card.state === 'cancelled'
            ? '已取消'
            : card.state === 'stale'
              ? '来源已变化'
              : '')
  );
}
export function ExportCard({ sessionId, card, chat, settings, onOpenTextExport }: Props) {
  const [open, setOpen] = useState(false);
  function openStudio() {
    try {
      localStorage.setItem(`talk:export:${sessionId}`, card.id);
    } catch {
      // 仅用于恢复入口，失败不影响导出。
    }
    setOpen(true);
  }
  const pending = card.pending && card.state === 'awaiting_selection';
  const label = stateLabel(card);

  return (
    <>
      <div className="export-card" role="group" aria-label="AI 设计网页">
        <div className="export-card-head">
          <Sparkles aria-hidden="true" />
          <strong>AI 设计网页</strong>
          <small>{label}</small>
        </div>
        {pending && (
          <>
            <p className="export-card-question">{card.prompt}</p>
            <ul className="export-card-points">
              {(card.pointTitles ?? []).map((title, index) => {
                const preferred = card.preferred?.includes(index) ?? true;
                const clues = card.pointVisuals?.[index] ?? [];
                const note = [
                  card.subtitles?.[index] ?? '',
                  clues.length ? `可图解：${clues.map((clue) => visualClueLabels[clue]).join('/')}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <li key={index} data-preferred={preferred}>
                    {preferred ? <Check aria-hidden="true" /> : <span className="export-card-box" aria-hidden="true" />}
                    <span>{title}</span>
                    <small>{note}</small>
                  </li>
                );
              })}
            </ul>
            {!!card.direction && <p className="export-card-direction">{card.direction}</p>}
            {!!card.notes?.length && (
              <ul className="export-card-notes">
                {card.notes.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            )}
            <button type="button" className="pill" onClick={openStudio}>
              查看要点并生成
            </button>
          </>
        )}
        {!pending && card.state !== 'failed' && card.state !== 'cancelled' && card.state !== 'stale' && (
          <>
            <p className="export-card-state">{card.title}</p>
            <button type="button" className="pill" onClick={openStudio}>
              <Eye />
              {card.currentVersion ? '打开作品' : '查看进度'}
            </button>
          </>
        )}
        {(card.state === 'failed' || card.state === 'cancelled' || card.state === 'stale') && (
          <>
            <p className="export-card-state">{card.error?.message ?? label}</p>
            <div className="export-card-actions">
              <button type="button" className="pill" onClick={openStudio}>
                返回选材
              </button>
              {onOpenTextExport && (
                <button type="button" className="export-card-link" onClick={onOpenTextExport}>
                  改用原文导出
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {open &&
        createPortal(
          <LazyStudio
            exportId={card.id}
            sessionId={sessionId}
            chat={chat}
            settings={settings}
            onClose={() => {
              setOpen(false);
            }}
            onBackToText={onOpenTextExport}
          />,
          document.body
        )}
    </>
  );
}
