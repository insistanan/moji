import type { ExportRecord, ExportVersionMeta } from '@shared/export/protocol.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { api, describe } from '../api/index.ts';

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

export { sceneText };

export function VersionPanel({
  record,
  spec,
  version,
  busy,
  onBusy,
  onError,
  onRefresh,
}: {
  record: ExportRecord;
  spec: PageSpec;
  version: number;
  busy: string;
  onBusy: (value: string) => void;
  onError: (value: string) => void;
  onRefresh: () => Promise<ExportRecord | undefined>;
}) {
  const currentMeta: ExportVersionMeta | undefined = record.versions.find((item) => item.version === version);
  const previousVersion = [...record.versions]
    .filter((item) => item.version < version)
    .sort((a, b) => b.version - a.version)[0];
  const nextVersion = [...record.versions]
    .filter((item) => item.version > version)
    .sort((a, b) => a.version - b.version)[0];
  return (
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
            previousVersion && void restore(record.id, version, previousVersion.version, onBusy, onRefresh, onError)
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
              第 {item.version} 版 · {item.kind === 'design' ? '生成' : item.kind === 'patch' ? '本地修改' : '局部重做'}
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
