import { diffLines } from 'diff';
import { useEffect, useRef, useState, useLayoutEffect, useMemo } from 'react';
import type { ChatChoice } from '@shared/settings/model.ts';
import { request, describe } from '../api/index.ts';
import { type Open } from './Desktop.tsx';
import { useRemembered, useRememberedScroll } from './windowMemory.tsx';
import { MaterialTools, mime, receive, RichText } from './References.tsx';
import { type Paper, type Saved, type Panel, combine } from './paper.ts';

function Changes({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => diffLines(before, after, { timeout: 150 }), [before, after]);
  return (
    <details className="paper-changes" open>
      <summary>查看文字变化</summary>
      {lines ? (
        lines.map((line, i) =>
          line.added ? (
            <ins key={i}>{line.value}</ins>
          ) : line.removed ? (
            <del key={i}>{line.value}</del>
          ) : (
            <span key={i}>{line.value}</span>
          )
        )
      ) : (
        <>
          <small>改动较多，显示完整原文</small>
          <p>{before}</p>
        </>
      )}
    </details>
  );
}
export function PaperEditor({
  panel,
  patch,
  refresh,
  onRemove,
  chat,
  open,
  report,
}: {
  panel: Panel;
  patch: (p: Partial<Panel>) => void;
  refresh: () => void;
  onRemove: () => void;
  chat?: ChatChoice;
  open: Open;
  report: (s: string) => void;
}) {
  const draft = panel.draft!;
  const dirty = panel.dirty;
  const [saving, setSaving] = useState(false);
  const [editMode, setEditMode] = useRemembered('editing', true);
  const [proposal, setProposal] = useRemembered<Paper | undefined>('proposal', undefined);
  const scroll = useRememberedScroll('textTop');
  const [versions, setVersions] = useState<{ revision: number; updated: number }[]>();
  const [pending, setPending] = useState(false);
  const task = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    patch({ locked: saving || pending || undefined, previewing: proposal ? true : undefined });
  }, [saving, pending, proposal]);
  useEffect(() => () => task.current?.abort(), []);
  function change(value: Partial<Paper>) {
    patch({ draft: { ...draft, ...value }, dirty: true });
  }
  async function save(copy = false) {
    if (saving) return;
    setSaving(true);
    try {
      const updated = await request<Saved>(
        'paper',
        copy ? { ...draft, id: undefined, revision: undefined, created: undefined } : draft
      );
      patch({ draft: updated, dirty: false });
      setVersions(undefined);
      refresh();
      report('已保存');
    } catch (e) {
      report(describe(e));
    } finally {
      setSaving(false);
    }
  }
  async function remove() {
    if (!draft.id || !confirm('删除这份内容及其历史版本？其他已保存的副本不受影响。')) return;
    setSaving(true);
    try {
      await request('paper/remove', { id: draft.id, revision: draft.revision });
      refresh();
      onRemove();
    } catch (e) {
      report(describe(e));
    } finally {
      setSaving(false);
    }
  }
  async function historyOf(version?: number) {
    setPending(true);
    try {
      if (version) {
        const old = await request<Paper>(`versions/${draft.id}?revision=${version}`);
        setProposal({ ...old, revision: draft.revision });
      } else setVersions(await request<{ revision: number; updated: number }[]>(`versions/${draft.id}`));
    } catch (e) {
      report(describe(e));
    } finally {
      setPending(false);
    }
  }
  async function refine() {
    if (!chat) return report('请先配置对话模型。');
    const instruction = prompt('希望怎样整理？', '整理行文，保留原意、个人观点和图片引用。');
    if (!instruction) return;
    const controller = new AbortController();
    task.current = controller;
    setPending(true);
    try {
      const result = await request<{ body: string }>(
        'organize',
        { instruction, text: draft.body, chat },
        controller.signal
      );
      setProposal({ ...draft, body: result.body });
    } catch (e) {
      if (!controller.signal.aborted) report(describe(e));
    } finally {
      task.current = null;
      setPending(false);
    }
  }
  function receiveMaterial(e: React.DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer.types.includes(mime)) return;
    const value = receive(e);
    if (saving || pending || proposal) return report('请先完成当前编辑。');
    if ((draft.id && draft.id === (value as Paper).id) || (draft.title === value.title && draft.body === value.body))
      return report('不能把内容追加到自身。');
    change(combine(draft, value));
  }
  return (
    <div
      className="paper-editor"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(mime)) e.preventDefault();
      }}
      onDrop={receiveMaterial}
    >
      <fieldset disabled={pending || saving || !!proposal}>
        <div className="paper-commands">
          <button onClick={() => setEditMode(!editMode)}>{editMode ? '预览' : '编辑'}</button>
          <button disabled={!draft.body} onClick={refine}>
            AI 整理
          </button>
          {draft.id && <button onClick={() => void historyOf()}>历史版本</button>}
          <button disabled={!draft.body.trim()} onClick={() => void save()}>
            {saving ? '保存中…' : dirty ? '保存修改' : '保存'}
          </button>
          {draft.id && (
            <>
              <button onClick={() => void save(true)}>另存副本</button>
              <button onClick={remove}>删除</button>
            </>
          )}
        </div>
        {editMode ? (
          <>
            <input
              className="paper-title"
              value={draft.title}
              placeholder="标题（可留空）"
              maxLength={180}
              onChange={(e) => change({ title: e.target.value })}
            />
            <input
              className="paper-tags"
              placeholder="标签，用空格分隔"
              value={draft.tags}
              maxLength={512}
              onChange={(e) => change({ tags: e.target.value })}
            />
            <textarea
              {...scroll}
              className="paper-body"
              placeholder="写下自己的理解，或拖入一份资料…"
              value={draft.body}
              onChange={(e) => change({ body: e.target.value })}
            />
          </>
        ) : (
          <>
            <h2>{draft.title}</h2>
            <RichText identity={`paper-${draft.id ?? panel.key}`} value={draft.body} preference={draft.view} />
          </>
        )}
        {draft.body && <MaterialTools value={draft} saved allowNote={draft.kind !== 'note'} />}
        {!!draft.sources.length && (
          <div className="paper-commands">
            来源{' '}
            {draft.sources.map((s, i) => (
              <button key={i} onClick={() => open(s.session, 'center', s.node)}>
                查看原对话 {i + 1}
              </button>
            ))}
          </div>
        )}
      </fieldset>
      {pending && (
        <small>
          正在整理… <button onClick={() => task.current?.abort()}>取消</button>
        </small>
      )}
      {versions && !proposal && !pending && !saving && (
        <div className="paper-commands">
          {!versions.length && <small>暂无历史版本</small>}
          {versions.map((v) => (
            <button key={v.revision} onClick={() => void historyOf(v.revision)}>
              第 {v.revision} 版 · {new Date(v.updated).toLocaleString()}
            </button>
          ))}
          <button onClick={() => setVersions(undefined)}>收起</button>
        </div>
      )}
      {proposal && (
        <section className="proposal">
          <small>修改预览 · 尚未替换</small>
          <h2>{proposal.title}</h2>
          <Changes before={draft.body} after={proposal.body} />
          <RichText
            identity={'revision-preview-' + panel.key}
            value={proposal.body}
            preference={proposal.view ?? draft.view}
          />
          <div className="paper-commands">
            <button onClick={() => setProposal(undefined)}>保留原文</button>
            <button
              onClick={() => {
                change(proposal);
                setProposal(undefined);
                setVersions(undefined);
              }}
            >
              采用此版
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
