import type { ExportRecord } from '@shared/export/protocol.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { walkNodes } from '@shared/export/validate.ts';
import { tableModeLabels } from '@shared/visual/table.ts';
import type { VisualView } from '@shared/visual/resource.ts';
import { api } from '../api/index.ts';
import type { useStoryPreview } from './useStoryPreview.ts';

type ResourceProps = {
  spec: PageSpec;
  busy: string;
  patch: (change: Parameters<typeof api.exportPatch>[1]['patch'], label: string) => Promise<void>;
};

const viewLabels: Record<VisualView, string> = {
  ...tableModeLabels,
  share: '占比图',
  tree: '知识树',
  outline: '大纲',
  workflow: '流程图',
  facts: '事实说明',
  comparison: '方案对比',
  checklist: '清单',
  palette: '色板',
};

export function VisualPanel({
  spec,
  resources,
  busy,
  patch,
}: ResourceProps & Pick<ReturnType<typeof useStoryPreview>, 'resources'>) {
  const visualItems: {
    scene: string;
    id: string;
    ref: string;
    view: VisualView;
    column?: string;
    views: VisualView[];
    columns?: string[];
  }[] = [];
  for (const scene of spec.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type !== 'visual' || !node.id) return;
      const resource = resources?.get(node.ref);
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
  return (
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
                    {viewLabels[view]}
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
  );
}

export function ImagePanel({
  spec,
  record,
  version,
  busy,
  patch,
}: ResourceProps & { record: ExportRecord; version: number }) {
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
  );
}

export function EvidencePanel({
  spec,
  record,
  scrollToScene,
}: {
  spec: PageSpec;
  record: ExportRecord;
  scrollToScene: (id: string) => void;
}) {
  const sources = record.brief?.publicSources ?? [];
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
  return (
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
  );
}
