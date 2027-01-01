import { useState } from 'react';
import { ArrowUp, ArrowDown, Download, Monitor, Pencil, RefreshCw, Smartphone, Trash2 } from 'lucide-react';
import type { ChatChoice } from '@shared/contracts.ts';
import type { ExportRecord, ExportVersionMeta } from '@shared/export/protocol.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { walkNodes } from '@shared/export/validate.ts';
import { resourcesOfBrief } from '@shared/export/resources.ts';
import type { VisualView } from '@shared/visual/resource.ts';
import { api, describe } from '../api.ts';
import { downloadStory } from './story/compile.ts';

import { formatBytes, useStoryPreview } from './useStoryPreview.ts';

function versionChanges(before: PageSpec, after: PageSpec) {
  const changes: string[] = [];
  if (before.title !== after.title) changes.push('标题：' + before.title + ' → ' + after.title);
  if (before.ending?.signature !== after.ending?.signature) changes.push('落款已修改');
  for (const [index, scene] of before.scenes.entries()) {
    const current = after.scenes.find((item) => item.id === scene.id);
    if (!current) changes.push('删除场景：' + scene.name);
    else if (JSON.stringify(current) !== JSON.stringify(scene)) changes.push('更新场景：' + current.name);
    else if (after.scenes.indexOf(current) !== index) changes.push('调整顺序：' + scene.name);
  }
  for (const item of after.content) {
    const old = before.content.find((entry) => entry.id === item.id);
    if (item.kind === 'text' && old?.kind === 'text' && item.text !== old.text)
      changes.push(old.text + ' → ' + item.text);
  }
  if (JSON.stringify(before.assets) !== JSON.stringify(after.assets)) changes.push('图片或裁切已更新');
  if (JSON.stringify(before.interactions) !== JSON.stringify(after.interactions)) changes.push('交互已更新');
  return [...new Set(changes.length ? changes : ['内容或显示设置已更新'])];
}

function sceneText(spec: PageSpec | undefined, id: string) {
  return spec?.scenes.find((scene) => scene.id === id)?.name ?? id;
}

const viewLabels: Record<string, string> = {
  table: '表格',
  matrix: '比较矩阵',
  line: '折线图',
  scatter: '散点图',
  bars: '条形图',
  share: '占比图',
  changes: '变化对比',
  steps: '步骤',
  timeline: '时间轴',
  metrics: '指标',
  diagram: '关系图',
  tree: '知识树',
  outline: '大纲',
  workflow: '流程图',
  facts: '事实说明',
  comparison: '方案对比',
  checklist: '清单',
  palette: '色板',
};

export function PreviewView({
  record,
  spec,
  version,
  chat,
  busy,
  error,
  onBusy,
  onError,
  onRefresh,
  onBackToText,
}: {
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
}) {
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [motion, setMotion] = useState<'full' | 'subtle'>(spec.motion ?? 'full');
  const [panelTab, setPanelTab] = useState<'edit' | 'scenes' | 'images' | 'visuals' | 'versions' | 'evidence' | null>(null);
  const [titleEdit, setTitleEdit] = useState<string>();
  const [signature, setSignature] = useState(spec.ending?.signature ?? '');
  const [reviseText, setReviseText] = useState('');
  const [reviseScenes, setReviseScenes] = useState<string[]>([]);
  const [showMobilePanel, setShowMobilePanel] = useState(false);
  const { frame, compiled, compileError, onFrameLoad, scrollToScene } = useStoryPreview({
    record,
    version,
    spec,
    motion,
    device,
    onError,
  });
  const sources = record.brief?.publicSources ?? [];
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

  function download() {
    if (!compiled?.checks || busy || compiled.checks.brokenImages) return;
    downloadStory(compiled.html, spec.title);
  }

  const currentMeta: ExportVersionMeta | undefined = record.versions.find((item) => item.version === version);
  const previousVersion = [...record.versions]
    .filter((item) => item.version < version)
    .sort((a, b) => b.version - a.version)[0];
  const nextVersion = [...record.versions]
    .filter((item) => item.version > version)
    .sort((a, b) => a.version - b.version)[0];
  const checks = compiled?.checks;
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
  const points = record.brief?.points ?? [];
  const evidenceByScene = new Map<string, { point: string; title: string }[]>();
  for (const entry of spec.coverage) {
    const point = points.find((item) => item.id === entry.point);
    if (!point) continue;
    for (const sceneId of entry.scenes) {
      const list = evidenceByScene.get(sceneId) ?? [];
      list.push({ point: point.id, title: point.title });
      evidenceByScene.set(sceneId, list);
    }
  }
  const resources = record.brief ? resourcesOfBrief(record.brief) : new Map();
  const visualItems: {
    scene: string;
    id: string;
    ref: string;
    view: string;
    column?: string;
    views: string[];
    columns?: string[];
  }[] = [];
  for (const scene of spec.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type !== 'visual' || !node.id) return;
      const resource = resources.get(node.ref);
      if (!resource) return;
      visualItems.push({
        scene: scene.name,
        id: node.id,
        ref: node.ref,
        view: node.view ?? resource.defaultView,
        column: node.column,
        views: resource.views,
        columns: resource.kind === 'table' ? resource.data.headers.slice(1) : undefined,
      });
    });
  }
  const images = spec.assets.map((asset) => ({
    asset,
    content: spec.content.filter((item) => item.kind === 'image').find((item) => item.asset === asset.id),
  }));
  const allowedImages = Array.from(
    new Map(
      (record.brief?.points ?? [])
        .flatMap((point) => point.materials)
        .filter((item) => item.kind === 'image' && item.imageId)
        .map((item) => [item.ref, item])
    ).values()
  );

  return (
    <div className="ai-preview" data-show-panel={showMobilePanel && !!panelTab}>
      <div className="ai-preview-main">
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
        {panelTab === 'edit' && (
          <section className="ai-tab-body">
            <p className="ai-hint">用一句话描述修改，只重做选中的场景，其余文案、数据与图片保持锁定。</p>
            <div role="group" aria-label="选择要修改的场景">
              改哪几幕（最多 4 幕）
              <div className="ai-scene-checks">
                {spec.scenes.map((scene) => (
                  <label key={scene.id} className="ai-chip">
                    <input
                      type="checkbox"
                      checked={reviseScenes.includes(scene.id)}
                      onChange={() => toggleScene(scene.id)}
                    />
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
        )}
        {panelTab === 'scenes' && (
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
                      onClick={() => {
                        const ids = spec.scenes.map((item) => item.id);
                        [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]];
                        void patch({ sceneOrder: ids }, 'order');
                      }}
                    >
                      <ArrowUp />
                    </button>
                    <button
                      type="button"
                      aria-label="下移场景"
                      disabled={index === spec.scenes.length - 1 || busy === 'order'}
                      onClick={() => {
                        const ids = spec.scenes.map((item) => item.id);
                        [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]];
                        void patch({ sceneOrder: ids }, 'order');
                      }}
                    >
                      <ArrowDown />
                    </button>
                    <button
                      type="button"
                      aria-label={`修改「${scene.name}」`}
                      title="局部重做这一幕"
                      onClick={() => {
                        setReviseScenes([scene.id]);
                        setPanelTab('edit');
                      }}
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
        )}
        {panelTab === 'images' && (
          <section className="ai-tab-body">
            {!images.length && <p className="ai-hint">这份作品没有使用图片。</p>}
            {images.map(({ asset, content }) => (
              <div key={asset.id} className="ai-image-row">
                <img src={api.exportAsset(record.id, version, asset.id)} alt="" loading="lazy" />
                <div>
                  <strong>{content?.kind === 'image' ? (content.caption ?? content.alt) : asset.id}</strong>
                  <small>
                    {asset.source} · 焦点 {asset.focus?.[0] ?? 50}% / {asset.focus?.[1] ?? 50}%
                    {asset.crop ? ` · 裁切 ${asset.crop.join(' ')}` : ''}
                  </small>
                  <div className="ai-image-tools">
                    {allowedImages.map((material) => (
                      <button
                        key={material.ref}
                        type="button"
                        className="ai-link"
                        disabled={!!busy || material.ref === asset.source}
                        onClick={() => void patch({ asset: { assetId: asset.id, ref: material.ref } }, 'asset')}
                      >
                        换成 {material.ref}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="ai-link"
                      disabled={!!busy}
                      onClick={() =>
                        void patch(
                          {
                            asset: {
                              assetId: asset.id,
                              focus: [Math.min(95, (asset.focus?.[0] ?? 50) + 10), asset.focus?.[1] ?? 50],
                            },
                          },
                          'asset'
                        )
                      }
                    >
                      焦点右移
                    </button>
                    {asset.crop && (
                      <button
                        type="button"
                        className="ai-link"
                        disabled={!!busy}
                        onClick={() => void patch({ asset: { assetId: asset.id, clearCrop: true } }, 'asset')}
                      >
                        清除裁切
                      </button>
                    )}
                  </div>
                  {content && (
                    <button
                      type="button"
                      className="ai-link"
                      disabled={!!busy}
                      onClick={() =>
                        void patch(
                          {
                            removeContent: spec.content
                              .filter((entry) => entry.kind === 'image' && entry.asset === asset.id)
                              .map((entry) => entry.id),
                          },
                          'remove'
                        )
                      }
                    >
                      移除图片
                    </button>
                  )}
                </div>
              </div>
            ))}
            {record.brief?.cautions?.length ? (
              <p className="ai-hint">图片只来自已获准的本地材料；未选中的图片不会出现在预览、源码或下载文件中。</p>
            ) : null}
          </section>
        )}
        {panelTab === 'visuals' && (
          <section className="ai-tab-body">
            {!visualItems.length && <p className="ai-hint">当前作品没有引用完整图表或表格资源。</p>}
            {visualItems.map((item) => (
              <div key={item.id} className="ai-image-row">
                <div>
                  <strong>{item.scene}</strong>
                  <small> {item.ref}</small>
                  <label>
                    视图
                    <select
                      value={item.view}
                      disabled={!!busy}
                      onChange={(e) =>
                        void patch({ visual: { node: item.id, view: e.target.value as VisualView } }, 'visual')
                      }
                    >
                      {item.views.map((view) => (
                        <option key={view} value={view}>
                          {viewLabels[view] ?? view}
                        </option>
                      ))}
                    </select>
                  </label>
                  {item.view === 'matrix' && item.columns?.length ? (
                    <label>
                      突出列
                      <select
                        value={item.column ?? ''}
                        disabled={!!busy}
                        onChange={(e) =>
                          void patch(
                            {
                              visual: e.target.value
                                ? { node: item.id, column: e.target.value }
                                : { node: item.id, clearColumn: true },
                            },
                            'visual'
                          )
                        }
                      >
                        <option value="">全部维度</option>
                        {item.columns.map((column) => (
                          <option key={column} value={column}>
                            {column}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <button
                    type="button"
                    className="ai-link"
                    disabled={!!busy}
                    onClick={() => void patch({ removeVisual: [item.id] }, 'remove')}
                  >
                    移除展示
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}
        {panelTab === 'versions' && (
          <section className="ai-tab-body">
            <p className="ai-hint">
              模型调用 {record.stats?.modelCalls ?? 0} 次
              {record.stats?.designMs ? ` · 生成耗时 ${(record.stats.designMs / 1000).toFixed(1)} 秒` : ''}
              {currentMeta ? ' · 当前第 ' + version + ' 版' : ''}
            </p>
            {currentMeta?.basedOn && record.specs[String(currentMeta.basedOn)] && (
              <details>
                <summary>与第 {currentMeta.basedOn} 版比较</summary>
                {versionChanges(record.specs[String(currentMeta.basedOn)], spec).map((change) => (
                  <p key={change}>{change}</p>
                ))}
              </details>
            )}
            <div className="ai-version-nav">
              <button
                type="button"
                className="ai-ghost"
                disabled={!previousVersion || busy === 'restore'}
                onClick={() =>
                  previousVersion &&
                  void restore(record.id, version, previousVersion.version, onBusy, onRefresh, onError)
                }
              >
                上一版
              </button>
              <button
                type="button"
                className="ai-ghost"
                disabled={!nextVersion || busy === 'restore'}
                onClick={() =>
                  nextVersion && void restore(record.id, version, nextVersion.version, onBusy, onRefresh, onError)
                }
              >
                下一版
              </button>
            </div>
            <ul className="ai-versions">
              {[...record.versions].reverse().map((item) => (
                <li key={item.version} data-current={item.version === version}>
                  <span>
                    第 {item.version} 版 ·{' '}
                    {item.kind === 'design' ? '生成' : item.kind === 'patch' ? '本地修改' : '局部重做'}
                    {item.sceneIds?.length ? ` · ${item.sceneIds.map((id) => sceneText(spec, id)).join('、')}` : ''}
                  </span>
                  {item.version === version ? (
                    <small>当前</small>
                  ) : (
                    <button
                      type="button"
                      className="ai-link"
                      disabled={busy === 'restore'}
                      onClick={() => void restore(record.id, version, item.version, onBusy, onRefresh, onError)}
                    >
                      恢复
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {panelTab === 'evidence' && (
          <section className="ai-tab-body">
            <p className="ai-hint">每个要点出现在哪些场景；来源核对需要你自己判断，校验通过不等于事实已核实。</p>
            <ul className="ai-evidence">
              {spec.scenes.map((scene) => (
                <li key={scene.id}>
                  <button type="button" className="ai-link" onClick={() => scrollToScene(scene.id)}>
                    {scene.name}
                  </button>
                  <div>
                    {(evidenceByScene.get(scene.id) ?? []).map((entry) => (
                      <span key={entry.point} className="ai-chip ai-chip-static">
                        {entry.point} · {entry.title}
                      </span>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
            <h4>引用的材料</h4>
            <ul className="ai-evidence-sources">
              {points.map((point) => (
                <li key={point.id}>
                  <strong>{point.title}</strong>
                  <ul>
                    {point.materials.map((material) => (
                      <li key={material.ref}>
                        <small>
                          {material.ref} · {material.role} · {material.title}
                        </small>
                        {material.text && <p>{material.text.slice(0, 120)}</p>}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            {!!sources.length && (
              <>
                <h4>公开来源</h4>
                <ul className="ai-public-sources">
                  {sources.map((source) => (
                    <li key={source.ref}>
                      <a href={source.url} target="_blank" rel="noreferrer noopener">
                        {source.title}
                      </a>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>
        )}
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
}

async function restore(
  exportId: string,
  baseVersion: number,
  version: number,
  onBusy: (v: string) => void,
  onRefresh: () => Promise<ExportRecord | undefined>,
  onError: (v: string) => void
) {
  onBusy('restore');
  onError('');
  try {
    await api.exportRestore(exportId, { baseVersion, version });
    await onRefresh();
  } catch (e) {
    onError(describe(e));
  } finally {
    onBusy('');
  }
}
