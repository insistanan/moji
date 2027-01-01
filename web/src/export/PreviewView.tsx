import { useState } from 'react';
import { ArrowUp, ArrowDown, Download, Monitor, Pencil, RefreshCw, Smartphone, Trash2 } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { ExportRecord, LayoutChecks } from '@shared/export/protocol.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { api, describe } from '../api/index.ts';
import { downloadStory } from './story/compile.ts';

import { formatBytes, useStoryPreview } from './useStoryPreview.ts';

import { VersionPanel, sceneText } from './PreviewVersions.tsx';
import { EvidencePanel, VisualPanel, ImagePanel } from './PreviewResources.tsx';

type PreviewProps = {
  record: ExportRecord;
  spec: PageSpec;
  version: number;
  chat?: ChatChoice;
  busy: string;
  error: string;
  onBusy: (value: string) => void;
  onError: (value: string) => void;
  onRefresh: () => Promise<ExportRecord | undefined>;
  onBackToText?: () => void;
};

function previewIssues(record: ExportRecord, spec: PageSpec, version: number, checks?: LayoutChecks) {
  const currentMeta = record.versions.find((item) => item.version === version);
  const issues: string[] = [];
  if (checks) {
    if (checks.overflow) issues.push('预览中存在横向溢出');
    for (const node of checks.overflowNodes) issues.push(`节点 ${node} 内容溢出`);
    if (checks.brokenImages) issues.push(`有 ${checks.brokenImages} 张图片未能显示`);
    if (checks.smallControls) issues.push(`有 ${checks.smallControls} 个控件触控区小于 44px`);
    if (checks.overlaps) issues.push('有内容相互遮挡');
    if (checks.longTitles) issues.push('标题过长');
    if (checks.inactiveControls) issues.push('有无法操作的控件');
  }
  for (const point of record.brief?.points ?? []) {
    if (!spec.coverage.some((entry) => entry.point === point.id)) issues.push('未覆盖：' + point.title);
  }
  if (currentMeta?.checks?.overflow) issues.push('上次编译报告存在横向溢出');
  return issues;
}

function usePreviewEdits({ record, version, chat, onBusy, onError, onRefresh }: PreviewProps) {
  const [reviseText, setReviseText] = useState('');
  const [reviseScenes, setReviseScenes] = useState<string[]>([]);
  async function patch(change: Parameters<typeof api.exportPatch>[1]['patch'], label: string) {
    onBusy(label);
    onError('');
    try {
      await api.exportPatch(record.id, {
        baseVersion: version,
        idempotencyKey: crypto.randomUUID(),
        patch: change,
      });
      await onRefresh();
    } catch (e) {
      onError(describe(e));
    } finally {
      onBusy('');
    }
  }

  async function revise() {
    if (!chat) return onError('未连接对话模型，请先在设置中选择模型。');
    if (reviseText.trim().length < 2) return onError('请描述想怎么改。');
    if (!reviseScenes.length) return onError('请先选择要修改的场景（最多 4 幕）。');
    onBusy('revise');
    onError('');
    try {
      await api.exportRevise(record.id, {
        baseVersion: version,
        idempotencyKey: crypto.randomUUID(),
        chat,
        instruction: reviseText.trim(),
        sceneIds: reviseScenes,
        lockRest: true,
      });
      await onRefresh();
    } catch (e) {
      onError(describe(e));
    } finally {
      onBusy('');
    }
  }

  function toggleScene(id: string) {
    setReviseScenes((previous) => {
      if (previous.includes(id)) return previous.filter((item) => item !== id);
      if (previous.length >= 4) return [...previous.slice(1), id];
      return [...previous, id];
    });
  }

  return { patch, revise, reviseText, setReviseText, reviseScenes, setReviseScenes, toggleScene };
}

function PreviewNotices({
  record,
  error,
  compileError,
  onBackToText,
}: Pick<PreviewProps, 'record' | 'error' | 'onBackToText'> & Pick<ReturnType<typeof useStoryPreview>, 'compileError'>) {
  return (
    <>
      {record.warning && <p className="ai-notice ai-pad-inline">{record.warning}</p>}
      {error && (
        <p className="ai-error ai-pad-inline" role="alert">
          {error}
        </p>
      )}
      {(record.state === 'failed' || record.state === 'stale') && record.error && (
        <div className="ai-error ai-pad-inline" role="alert">
          {record.error.message}
          {record.error.details?.length ? `（${record.error.details.slice(0, 3).join('；')}）` : ''}
        </div>
      )}
      {compileError && (
        <div className="ai-error ai-pad-inline" role="alert">
          {compileError}
          {onBackToText && (
            <button type="button" onClick={onBackToText}>
              改用原文导出
            </button>
          )}
        </div>
      )}
    </>
  );
}
function RevisionPanel({
  spec,
  busy,
  chat,
  edits,
}: Pick<PreviewProps, 'spec' | 'busy' | 'chat'> & { edits: ReturnType<typeof usePreviewEdits> }) {
  const { reviseScenes, toggleScene, reviseText, setReviseText, revise } = edits;
  return (
    <section className="ai-tab-body">
      <p className="ai-hint">用一句话描述修改，只重做选中的场景，其余文案、数据与图片保持锁定。</p>
      <div role="group" aria-label="选择要修改的场景">
        改哪几幕（最多 4 幕）
        <div className="ai-scene-checks">
          {spec.scenes.map((scene) => (
            <label key={scene.id} className="ai-chip">
              <input type="checkbox" checked={reviseScenes.includes(scene.id)} onChange={() => toggleScene(scene.id)} />
              {scene.name}
            </label>
          ))}
        </div>
      </div>
      <label>
        修改要求
        <textarea
          rows={3}
          maxLength={400}
          value={reviseText}
          placeholder="例如：把首屏的宣传语去掉，直接用两条对话分开的过程"
          onChange={(e) => setReviseText(e.target.value)}
        />
      </label>
      <p className="ai-hint">
        {reviseScenes.length
          ? `只修改「${reviseScenes.map((id) => sceneText(spec, id)).join('」「')}」，保留其余 ${spec.scenes.length - reviseScenes.length} 幕。`
          : '先选择要修改的场景。'}
      </p>
      <button
        type="button"
        className="pill ai-primary"
        disabled={busy === 'revise' || !chat}
        onClick={() => void revise()}
      >
        <RefreshCw />
        {busy === 'revise' ? '正在提交…' : '局部重做'}
      </button>
    </section>
  );
}
export function PreviewView(props: PreviewProps) {
  const { record, spec, version, chat, busy, error, onError, onBackToText } = props;
  const edits = usePreviewEdits(props);
  const { patch, setReviseScenes } = edits;
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [motion, setMotion] = useState<'full' | 'subtle'>(spec.motion ?? 'full');
  const [panelTab, setPanelTab] = useState<'edit' | 'scenes' | 'images' | 'visuals' | 'versions' | 'evidence' | null>(
    null
  );
  const [titleEdit, setTitleEdit] = useState<string>();
  const [signature, setSignature] = useState(spec.ending?.signature ?? '');
  const [showMobilePanel, setShowMobilePanel] = useState(false);
  const { frame, compiled, compileError, onFrameLoad, scrollToScene, resources } = useStoryPreview({
    record,
    version,
    spec,
    motion,
    device,
    onError,
  });
  function download() {
    if (!compiled?.checks || busy || compiled.checks.brokenImages) return;
    downloadStory(compiled.html, spec.title);
  }

  const checks = compiled?.checks;
  const issues = previewIssues(record, spec, version, checks);
  return (
    <div className="ai-preview" data-show-panel={showMobilePanel && !!panelTab}>
      <div className="ai-preview-main">
        {toolbar()}
        <PreviewNotices record={record} error={error} compileError={compileError} onBackToText={onBackToText} />
        <div className="ai-stage" data-device={device}>
          {compiled ? (
            <iframe
              ref={frame}
              key={`${version}-${motion}-${compiled.html.length}`}
              className="ai-frame"
              sandbox="allow-scripts"
              title="作品预览"
              referrerPolicy="no-referrer"
              srcDoc={compiled.html}
              onLoad={onFrameLoad}
            />
          ) : (
            !compileError && (
              <div className="page-loading" role="status">
                正在装配图片与页面…
              </div>
            )
          )}
        </div>
        {compiled && (
          <div className="ai-checks">
            <span>尺寸 {device === 'phone' ? '390px 手机宽度' : '自适应桌面宽度'}</span>
            <span>{!checks ? '正在检查版面…' : issues.length ? issues.join('；') : '未发现溢出或空图'}</span>
            {compiled.warnings.map((warning, index) => (
              <span key={index} className="ai-warn">
                {warning}
              </span>
            ))}
            {(record.brief?.cautions ?? []).map((caution, index) => (
              <span key={index} className="ai-warn">
                需核对：{caution.text}
              </span>
            ))}
          </div>
        )}
      </div>
      <aside className="ai-panel" aria-label="修改与依据">
        <nav className="ai-tabs" role="tablist" aria-label="修改面板">
          {(
            [
              ['edit', '局部重做'],
              ['scenes', '场景与标题'],
              ['images', '图片'],
              ['visuals', '图表资源'],
              ['versions', '版本'],
              ['evidence', '依据核对'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={panelTab === key}
              onClick={() => setPanelTab(panelTab === key ? null : key)}
            >
              {label}
            </button>
          ))}
        </nav>
        {panelTab === 'edit' && <RevisionPanel edits={edits} spec={spec} busy={busy} chat={chat} />}
        {panelTab === 'scenes' && (
          <ScenePanel
            spec={spec}
            busy={busy}
            patch={patch}
            scrollToScene={scrollToScene}
            titleEdit={titleEdit}
            setTitleEdit={setTitleEdit}
            signature={signature}
            setSignature={setSignature}
            reviseScene={(id) => {
              setReviseScenes([id]);
              setPanelTab('edit');
            }}
          />
        )}
        {panelTab === 'images' && (
          <ImagePanel record={record} spec={spec} version={version} busy={busy} patch={patch} />
        )}
        {panelTab === 'visuals' && <VisualPanel spec={spec} resources={resources} busy={busy} patch={patch} />}
        {panelTab === 'versions' && <VersionPanel {...props} />}
        {panelTab === 'evidence' && <EvidencePanel record={record} spec={spec} scrollToScene={scrollToScene} />}
        {!panelTab && (
          <div className="ai-tab-empty">
            <p className="ai-hint">选择上方一项来修改标题、场景顺序、图片、落款，或让模型只重做某一幕。</p>
            <p className="ai-hint">
              模型调用 {record.stats?.modelCalls ?? 0} 次
              {record.stats?.bytes ? ` · 成品 ${formatBytes(record.stats.bytes)}` : ''}
            </p>
          </div>
        )}
      </aside>
    </div>
  );
  function toolbar() {
    return (
      <div className="ai-toolbar">
        <div className="ai-toolbar-group">
          <button
            type="button"
            aria-pressed={device === 'desktop'}
            title="桌面宽度"
            onClick={() => setDevice('desktop')}
          >
            <Monitor />
            桌面
          </button>
          <button type="button" aria-pressed={device === 'phone'} title="手机宽度" onClick={() => setDevice('phone')}>
            <Smartphone />
            手机
          </button>
          <button
            type="button"
            aria-pressed={motion === 'full'}
            onClick={() => setMotion(motion === 'full' ? 'subtle' : 'full')}
            title="切换完整动效 / 少动效（仅影响预览与下载）"
          >
            {motion === 'full' ? '完整动效' : '少动效'}
          </button>
        </div>
        <div className="ai-toolbar-group">
          {compiled && (
            <small className="ai-size">
              {formatBytes(compiled.bytes)} · {compiled.imageCount} 张图
            </small>
          )}
          <button type="button" className="ai-panel-toggle" onClick={() => setShowMobilePanel(!showMobilePanel)}>
            {showMobilePanel ? '查看作品' : '修改'}
          </button>
          <button
            type="button"
            className="pill ai-primary"
            disabled={!checks || !!busy || !!checks.brokenImages}
            onClick={download}
          >
            <Download />
            下载 HTML
          </button>
        </div>
      </div>
    );
  }
}

function ScenePanel({
  spec,
  busy,
  patch,
  scrollToScene,
  titleEdit,
  setTitleEdit,
  signature,
  setSignature,
  reviseScene,
}: Pick<PreviewProps, 'spec' | 'busy'> & {
  patch: ReturnType<typeof usePreviewEdits>['patch'];
  scrollToScene: (id: string) => void;
  titleEdit?: string;
  setTitleEdit: (title?: string) => void;
  signature: string;
  setSignature: (value: string) => void;
  reviseScene: (id: string) => void;
}) {
  function moveScene(index: number, direction: -1 | 1) {
    const ids = spec.scenes.map((item) => item.id);
    const target = index + direction;
    [ids[target], ids[index]] = [ids[index], ids[target]];
    void patch({ sceneOrder: ids }, 'order');
  }
  return (
    <section className="ai-tab-body">
      <label>
        标题
        <input
          value={titleEdit ?? spec.title}
          maxLength={60}
          onChange={(e) => setTitleEdit(e.target.value)}
          onBlur={() => {
            if (titleEdit !== undefined && titleEdit.trim() && titleEdit.trim() !== spec.title)
              void patch({ title: titleEdit.trim() }, 'title');
            else setTitleEdit(undefined);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
      </label>
      <div className="ai-scene-list">
        {spec.scenes.map((scene, index) => (
          <div key={scene.id} className="ai-scene-row">
            <button type="button" className="ai-scene-name" onClick={() => scrollToScene(scene.id)}>
              {index + 1}. {scene.name}
            </button>
            <span className="ai-scene-tools">
              <button
                type="button"
                aria-label="上移场景"
                disabled={index === 0 || busy === 'order'}
                onClick={() => moveScene(index, -1)}
              >
                <ArrowUp />
              </button>
              <button
                type="button"
                aria-label="下移场景"
                disabled={index === spec.scenes.length - 1 || busy === 'order'}
                onClick={() => moveScene(index, 1)}
              >
                <ArrowDown />
              </button>
              <button
                type="button"
                aria-label={`修改「${scene.name}」`}
                title="局部重做这一幕"
                onClick={() => reviseScene(scene.id)}
              >
                <Pencil />
              </button>
              <button
                type="button"
                aria-label={`删除「${scene.name}」`}
                title="删除这一幕"
                disabled={spec.scenes.length <= 1 || busy === 'remove'}
                onClick={() => void patch({ removeScenes: [scene.id] }, 'remove')}
              >
                <Trash2 />
              </button>
            </span>
          </div>
        ))}
      </div>
      <label>
        落款
        <input
          value={signature}
          maxLength={60}
          placeholder="可选：署名或一句收束"
          onChange={(e) => setSignature(e.target.value)}
          onBlur={() => {
            if (signature !== (spec.ending?.signature ?? '')) void patch({ signature }, 'signature');
          }}
        />
      </label>
    </section>
  );
}
