import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, ArrowDown, Eye, Pencil, Trash2, X } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type {
  ExportMode,
  ExportRecord,
  ExportSelection,
  ProposalData,
  SelectionPoint,
} from '@shared/export/protocol.ts';
import { mergeVisualClues, visualClueLabels } from '@shared/visual/visuals.ts';
import { api, describe } from '../api/index.ts';

type Sources = ExportRecord['sources'];
type PointEditor = {
  sources: Sources;
  sourceMap: Map<string, Sources[number]>;
  patchPoint: (id: string, change: Partial<SelectionPoint>) => void;
};
function PointSources({ point, sources, sourceMap, patchPoint }: PointEditor & { point: SelectionPoint }) {
  return (
    <div className="ai-point-sources">
      {point.refs.map((ref) => {
        const source = sourceMap.get(ref);
        if (!source) return null;
        return (
          <div key={ref} className="ai-source">
            {source.imageSrc && <img src={source.imageSrc} alt="" loading="lazy" />}
            <div>
              <small>
                {source.role} ·{' '}
                {source.kind === 'image'
                  ? '图片'
                  : source.kind === 'link'
                    ? '来源链接'
                    : source.kind === 'attachment'
                      ? '附件名称'
                      : '文字'}
                {source.visuals?.length
                  ? ` · 可图解：${source.visuals.map((clue) => visualClueLabels[clue]).join('、')}`
                  : ''}
              </small>
              <p>{source.preview ?? source.summary}</p>
            </div>
            <button
              type="button"
              aria-label="从要点移除该材料"
              title="从要点移除该材料"
              onClick={() => patchPoint(point.id, { refs: point.refs.filter((item) => item !== ref) })}
            >
              <X />
            </button>
          </div>
        );
      })}
      <details className="ai-add-source">
        <summary>补选材料</summary>
        {sources
          .filter((source) => !point.refs.includes(source.ref) && source.kind !== 'attachment')
          .map((source) => (
            <button
              key={source.ref}
              type="button"
              disabled={point.refs.length >= 8}
              onClick={() => patchPoint(point.id, { refs: [...point.refs, source.ref].slice(0, 8) })}
            >
              + {source.role}：{source.summary.slice(0, 60)}
              {source.visuals?.length
                ? ` · 可图解：${source.visuals.map((clue) => visualClueLabels[clue]).join('、')}`
                : ''}
            </button>
          ))}
      </details>
    </div>
  );
}

function PointList({
  points,
  sources,
  sourceMap,
  patchPoint,
  editing,
  setEditing,
  openSource,
  setOpenSource,
  move,
  removePoint,
}: PointEditor & {
  points: SelectionPoint[];
  editing?: string;
  setEditing: (id?: string) => void;
  openSource?: string;
  setOpenSource: (id?: string) => void;
  move: (id: string, delta: number) => void;
  removePoint: (id: string) => void;
}) {
  return (
    <ul className="ai-points">
      {points.map((point, index) => {
        const count = point.refs.length;
        const chars = point.refs.reduce((sum, ref) => sum + (sourceMap.get(ref)?.preview?.length ?? 0), 0);
        const clues = mergeVisualClues(point.refs.map((ref) => sourceMap.get(ref)?.visuals)).map(
          (clue) => visualClueLabels[clue]
        );
        const open = openSource === point.id;
        return (
          <li key={point.id} className="ai-point" data-enabled={point.enabled}>
            <div className="ai-point-row">
              <label className="ai-point-main">
                <input
                  type="checkbox"
                  checked={point.enabled}
                  onChange={(e) => patchPoint(point.id, { enabled: e.target.checked })}
                />
                {editing === point.id ? (
                  <input
                    className="ai-point-edit"
                    autoFocus
                    value={point.title}
                    maxLength={60}
                    aria-label="要点标题"
                    onChange={(e) => patchPoint(point.id, { title: e.target.value })}
                    onBlur={() => setEditing(undefined)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setEditing(undefined);
                    }}
                  />
                ) : (
                  <span className="ai-point-title">{point.title}</span>
                )}
              </label>
              <button
                type="button"
                className="ai-link"
                aria-expanded={open}
                onClick={() => setOpenSource(open ? undefined : point.id)}
              >
                {count} 份材料{chars ? ` · ${chars} 字` : ''}
              </button>
              <span className="ai-point-tools">
                <button
                  type="button"
                  aria-label="上移"
                  title="上移"
                  disabled={index === 0}
                  onClick={() => move(point.id, -1)}
                >
                  <ArrowUp />
                </button>
                <button
                  type="button"
                  aria-label="下移"
                  title="下移"
                  disabled={index === points.length - 1}
                  onClick={() => move(point.id, 1)}
                >
                  <ArrowDown />
                </button>
                <button type="button" aria-label="修改标题" title="修改标题" onClick={() => setEditing(point.id)}>
                  <Pencil />
                </button>
                <button
                  type="button"
                  aria-label="删除要点"
                  title="删除要点"
                  disabled={points.length <= 1}
                  onClick={() => removePoint(point.id)}
                >
                  <Trash2 />
                </button>
              </span>
            </div>
            {!!clues.length && (
              <div className="ai-clues">
                <span>可图解</span>
                {clues.map((clue) => (
                  <em key={clue}>{clue}</em>
                ))}
              </div>
            )}
            {open && <PointSources point={point} sources={sources} sourceMap={sourceMap} patchPoint={patchPoint} />}
          </li>
        );
      })}
    </ul>
  );
}

function useSelectionTotals(points: SelectionPoint[], sources: Sources) {
  const sourceMap = useMemo(() => new Map(sources.map((item) => [item.ref, item])), [sources]);
  const enabledRefs = useMemo(() => {
    const refs = new Set<string>();
    for (const point of points) if (point.enabled) for (const ref of point.refs) refs.add(ref);
    return refs;
  }, [points]);
  const totalChars = useMemo(() => {
    let total = 0;
    for (const ref of enabledRefs) {
      const source = sourceMap.get(ref);
      if (source?.preview) total += source.preview.length;
    }
    return total;
  }, [enabledRefs, sourceMap]);
  const enabledCount = points.filter((point) => point.enabled).length;
  return { sourceMap, enabledRefs, totalChars, enabledCount };
}

function ProposalCautions({ data }: { data: ProposalData }) {
  const cautions = data.cautions ?? [];
  if (!cautions.length) return null;
  return (
    <ul className="ai-cautions">
      {cautions.map((caution, index) => (
        <li key={index} data-kind={caution.kind}>
          {caution.kind === 'conflict' ? '冲突' : caution.kind === 'sensitive' ? '保密' : '待核对'}：{caution.text}
        </li>
      ))}
    </ul>
  );
}
function SelectionActions({
  busy,
  hasVersion,
  enabledCount,
  total,
  chat,
  onPreview,
  remove,
  generate,
}: {
  busy: string;
  hasVersion: boolean;
  enabledCount: number;
  total: number;
  chat?: ChatChoice;
  onPreview: () => void;
  remove: () => Promise<void>;
  generate: () => Promise<void>;
}) {
  return (
    <footer className="ai-footer">
      <button type="button" className="ai-ghost ai-danger" disabled={!!busy} onClick={() => void remove()}>
        移除草稿
      </button>
      {hasVersion && (
        <button type="button" className="ai-ghost" disabled={!!busy} onClick={onPreview}>
          返回作品
        </button>
      )}
      <button
        type="button"
        className="pill ai-primary"
        disabled={!!busy || !enabledCount || !chat}
        onClick={() => void generate()}
      >
        <Eye />
        {busy === 'confirm' ? '正在开始…' : enabledCount === total && total ? '按建议生成预览' : '生成预览'}
      </button>
    </footer>
  );
}

export function SelectionView({
  record,
  chat,
  busy,
  notice,
  error,
  hasVersion,
  onBusy,
  onNotice,
  onError,
  onPreview,
  onRefresh,
  onClose,
}: {
  record: ExportRecord;
  chat?: ChatChoice;
  busy: string;
  notice: string;
  error: string;
  hasVersion: boolean;
  onBusy: (value: string) => void;
  onNotice: (value: string) => void;
  onError: (value: string) => void;
  onPreview: () => void;
  onRefresh: () => Promise<ExportRecord | undefined>;
  onClose: () => void;
}) {
  const data = record.proposal?.data;
  const [points, setPoints] = useState<SelectionPoint[]>(() => initialPoints(record));
  const [audience, setAudience] = useState(data?.audience ?? '');
  const [question, setQuestion] = useState(data?.question ?? '');
  const [direction, setDirection] = useState(data?.direction ?? '');
  const [instruction, setInstruction] = useState(record.selection?.instruction ?? '');
  const [mode, setMode] = useState<ExportMode>(record.selection?.mode ?? data?.mode ?? 'story');
  const [openSource, setOpenSource] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [supplement, setSupplement] = useState('');
  const proposalVersion = record.proposal?.version ?? 0;
  const sources = record.sources;
  const pending = useRef<{ signature: string; key: string } | undefined>(undefined);

  useEffect(() => {
    setPoints(initialPoints(record));
    const fields = record.selection ?? record.proposal?.data;
    setAudience(fields?.audience ?? '');
    setQuestion(fields?.question ?? '');
    setDirection(fields?.direction ?? '');
    setInstruction(record.selection?.instruction ?? '');
    setMode(record.selection?.mode ?? record.proposal?.data?.mode ?? 'story');
    setEditing(undefined);
    setOpenSource(undefined);
  }, [proposalVersion, record.currentVersion]);

  const { sourceMap, enabledRefs, totalChars, enabledCount } = useSelectionTotals(points, sources);

  function patchPoint(id: string, change: Partial<SelectionPoint>) {
    setPoints((previous) => previous.map((point) => (point.id === id ? { ...point, ...change } : point)));
    onError('');
  }
  function move(id: string, delta: number) {
    setPoints((previous) => {
      const index = previous.findIndex((point) => point.id === id);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= previous.length) return previous;
      const next = previous.slice();
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }
  function removePoint(id: string) {
    setPoints((previous) => (previous.length <= 1 ? previous : previous.filter((point) => point.id !== id)));
  }
  function addPoint() {
    if (points.length >= 8) return;
    const used = new Set(points.flatMap((point) => point.refs));
    const ref = sources.find((source) => !used.has(source.ref) && source.kind !== 'attachment')?.ref ?? sources[0]?.ref;
    if (!ref) return;
    const nextId = `p${Math.max(0, ...points.map((point) => Number(point.id.slice(1)) || 0)) + 1}`;
    setPoints((previous) => [...previous, { id: nextId, title: '新增要点', refs: [ref], enabled: true }]);
    setEditing(nextId);
  }
  function buildSelection(): ExportSelection {
    return {
      audience: audience.trim(),
      question: question.trim(),
      direction: direction.trim(),
      instruction: instruction.trim(),
      mode,
      points: points.map((point) => ({
        ...point,
        title: point.title.trim() || '未命名要点',
        refs: point.refs.slice(0, 8),
      })),
    };
  }
  async function generate() {
    if (!chat) return onError('未连接对话模型，请先在设置中选择模型。');
    if (!enabledCount) return onError('请至少保留一个要点。');
    if (points.some((point) => point.enabled && !point.refs.length))
      return onError('请为每个已选要点保留至少一份材料。');
    onBusy('confirm');
    onError('');
    try {
      const selection = buildSelection();
      const signature = JSON.stringify([proposalVersion, chat, selection]);
      if (pending.current?.signature !== signature) pending.current = { signature, key: crypto.randomUUID() };
      const result = await api.exportConfirm(record.id, {
        proposalVersion,
        idempotencyKey: pending.current.key,
        chat,
        selection,
      });
      pending.current = undefined;
      onPreview();
      await onRefresh();
      onNotice(result.duplicate ? '已收到这次生成请求。' : '');
    } catch (e) {
      onError(describe(e));
    } finally {
      onBusy('');
    }
  }
  async function repropose() {
    if (!chat) return onError('未连接对话模型，请先在设置中选择模型。');
    onBusy('repropose');
    onError('');
    try {
      await api.exportRepropose(record.id, {
        chat,
        refs: [...enabledRefs],
        expectedVersion: proposalVersion,
        audience: audience.trim() || undefined,
        instruction: supplement.trim() || undefined,
        mode,
      });
      setSupplement('');
      await onRefresh();
    } catch (e) {
      onError(describe(e));
    } finally {
      onBusy('');
    }
  }
  async function remove() {
    if (!confirm('移除这份导出草稿？已下载的网页不受影响。')) return;
    onBusy('remove');
    try {
      await api.exportRemove(record.id);
      onClose();
    } catch (e) {
      onError(describe(e));
    } finally {
      onBusy('');
    }
  }
  if (!data) return null;
  return (
    <div className="ai-select">
      <div className="ai-pad ai-proposal">
        <p className="ai-proposal-question">{question || '想让读者先看到哪一面？'}</p>
        <p className="ai-proposal-direction">{direction}</p>
        {record.sourceNote && <p className="ai-proposal-note">{record.sourceNote}</p>}
        <PointList
          points={points}
          sources={sources}
          sourceMap={sourceMap}
          patchPoint={patchPoint}
          editing={editing}
          setEditing={setEditing}
          openSource={openSource}
          setOpenSource={setOpenSource}
          move={move}
          removePoint={removePoint}
        />
        <button type="button" className="ai-ghost ai-add-point" disabled={points.length >= 8} onClick={addPoint}>
          新增要点
        </button>
        <ProposalCautions data={data} />
      </div>
      <div className="ai-pad ai-select-fields">
        <div className="ai-field-row">
          <label>
            给谁看
            <input
              value={audience}
              maxLength={80}
              placeholder="例如：第一次听说墨叽的朋友"
              onChange={(e) => setAudience(e.target.value)}
            />
          </label>
          <label>
            想回答的问题
            <input
              value={question}
              maxLength={120}
              placeholder="一个问题，会改变成品"
              onChange={(e) => setQuestion(e.target.value)}
            />
          </label>
        </div>
        <label>
          呈现方式
          <div className="entry-mode" role="group" aria-label="呈现方式">
            <button type="button" aria-pressed={mode === 'explainer'} onClick={() => setMode('explainer')}>
              知识讲解
            </button>
            <button type="button" aria-pressed={mode === 'story'} onClick={() => setMode('story')}>
              自由设计
            </button>
          </div>
        </label>
        <label>
          设计方向
          <textarea value={direction} maxLength={300} rows={2} onChange={(e) => setDirection(e.target.value)} />
        </label>
        <label>
          页面要求
          <input
            value={instruction}
            maxLength={400}
            placeholder="例如：保留原话，少用动画"
            onChange={(e) => setInstruction(e.target.value)}
          />
        </label>
        <div className="ai-field-row ai-supplement">
          <label>
            补充要求
            <input
              value={supplement}
              maxLength={300}
              placeholder="例如：只要前两点，别像说明书"
              onChange={(e) => setSupplement(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="ai-ghost"
            disabled={!supplement.trim() || !!busy || !enabledRefs.size}
            onClick={() => void repropose()}
          >
            {busy === 'repropose' ? '更新中…' : '按补充要求更新要点'}
          </button>
        </div>
        <p className="ai-send-scope" role="note">
          本次将把已勾选的 {enabledRefs.size} 份材料（约 {totalChars}{' '}
          字）与设计方向发送给所选模型，生成一页可离线打开的网页；不附带其他对话内容、附件原件或隐藏分支。
          {chat ? ` 模型：${chat.model}` : ' 尚未选择模型。'}
        </p>
        {error && (
          <p className="ai-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="ai-notice" role="status">
            {notice}
          </p>
        )}
      </div>
      <SelectionActions
        busy={busy}
        hasVersion={hasVersion}
        enabledCount={enabledCount}
        total={points.length}
        chat={chat}
        onPreview={onPreview}
        remove={remove}
        generate={generate}
      />
    </div>
  );
}

function initialPoints(record: ExportRecord): SelectionPoint[] {
  const data: ProposalData | undefined = record.proposal?.data;
  if (!data) return [];
  if (record.selection) return record.selection.points;
  return data.points.map(({ suggested, ...point }) => ({ ...point, enabled: suggested }));
}
