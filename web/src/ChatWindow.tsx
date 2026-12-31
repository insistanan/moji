import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { AnimatePresence } from 'motion/react';
import { ChevronDown, MessageSquarePlus } from 'lucide-react';
import { SplitPicker } from './workbench/SplitPicker.tsx';
import { maxImages, type ChatChoice, type Settings } from '@shared/contracts.ts';
import { api, ApiError, request } from './api.ts';
import { Mark } from './ui/Mark.tsx';
import { MessageIndex } from './navigation/Navigation.tsx';
import { useHistory } from './navigation/useHistory.ts';
import { SettingsPanel, type Panel } from './settings/SettingsPanel.tsx';
import { Composer } from './chat/Composer.tsx';
import { Conversation, type RewindTarget } from './chat/Conversation.tsx';
import { Horizon } from './home/Horizon.tsx';
import { RewindDialog } from './chat/RewindDialog.tsx';
import { UndoNotice } from './chat/UndoNotice.tsx';
import {
  groupVolumes,
  attachmentLimit,
  prepareDocument,
  type InputFile,
  type LocalDocument,
} from './workbench/documents.ts';
import { storeDocuments, storeImages, useComposer } from './chat/useComposer.ts';
import { usePage } from './chat/usePage.ts';
import { useReadingPosition } from './chat/useReadingPosition.ts';
import { useDraftAction } from './chat/useDraftAction.ts';
import { useToolAccess } from './chat/useToolAccess.ts';
import {
  arrange,
  box,
  BranchMenu,
  Frame,
  useSelection,
  type Branch,
  type Index,
  type Move,
  type Open,
  type Pane,
  type Place,
} from './workbench/Desktop.tsx';
import {
  useRelays,
  Quotes,
  TransferContext,
  mime,
  receive,
  type Transfer,
  type Material,
} from './workbench/References.tsx';
import { CloseWindowDialog } from './workbench/CloseWindowDialog.tsx';
import { useSplit } from './workbench/useSplit.ts';

export type Seed = Pick<Pane, 'origin' | 'quote' | 'question' | 'model'>;
interface WindowProps {
  split: ReturnType<typeof useSplit>;
  archive: ReturnType<typeof useHistory>['archive'];
  created: () => void;
  quotes: Material[];
  setQuotes: Dispatch<SetStateAction<Record<string, Material[]>>>;
  transfer: Transfer;
  pane: Pane;
  panes: Pane[];
  setPanes: Dispatch<SetStateAction<Pane[]>>;
  branches: Branch[];
  items: NonNullable<ReturnType<typeof useHistory>['items']>;
  unread: Set<string>;
  settings?: Settings;
  update: (s: Settings) => void;
  move: Move;
  open: Open;
  add: (place: Place, seed: Seed) => void;
  setIndex: (index: Index) => void;
}

export function ChatWindow({
  split,
  archive,
  created,
  quotes,
  setQuotes,
  transfer,
  pane,
  panes,
  setPanes,
  branches,
  items,
  unread,
  settings: global,
  update,
  move,
  open,
  add,
  setIndex,
}: WindowProps) {
  const { id, key, origin, place } = pane;
  const central = place === 'center';
  const [panel, setPanel] = useState<Panel>();
  const [rewind, setRewind] = useState<RewindTarget>();
  const [switching, setSwitching] = useState<string | null>();
  const [main, setMain] = useState<HTMLElement | null>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const auto = useRef(!!pane.question);
  const chosen = pane.model;
  const settings =
    chosen && global && global.chatChannels.some((c) => c.id === chosen.channelId && c.models.includes(chosen.model))
      ? { ...global, chat: chosen }
      : global;
  const { page, setPage, updateAccess, problem, retry, storageNotice, syncing } = usePage(id, place !== 'rest');
  const { scroll, questions, current, below, jump, bottom } = useReadingPosition(id, page?.parts, place);
  const selection = useSelection(main);
  const relays = useRelays(id, settings?.chat, place !== 'rest');
  const hasSelection = pane.quote !== undefined;
  const references = [...(hasSelection ? [{ title: '选段', body: pane.quote! }] : []), ...quotes];
  function clearReferences() {
    setQuotes((prev) => ({ ...prev, [key]: (prev[key] ?? []).filter((v) => !quotes.includes(v)) }));
  }
  const { busy, act, error: actionError } = useDraftAction(key, switching !== undefined && switching === page?.leafId);
  const tools = useToolAccess({ id, page, settings, configure: setPanel, updateAccess, act });
  const composer = useComposer(id ?? key, page);
  const { text, images, documents } = composer;
  const hasFiles = !!(images.length || documents.length);
  const dirty = Boolean(text || hasFiles || relays.busy || busy || pane.quote);
  useLayoutEffect(() => {
    if (dirty !== !!pane.dirty) patch({ dirty });
  }, [dirty]);
  useEffect(() => {
    if (place !== 'rest' || !id || dirty || quotes.length || pane.parked || branches.some((b) => b.session === id))
      return;
    setPanes((all) => all.filter((p) => p.key !== key || p.place !== 'rest' || !!p.parked || !!p.dirty));
  }, [place, id, dirty, quotes.length, pane.parked, branches]);
  const error = actionError || composer.notice;
  const running = page?.run;
  const available = place !== 'rest' && !!settings && !syncing && !problem && !busy && (!id || !!page);
  const independent = /^\/(?:side|handoff)(?:\s|$)/i.test(text.trim());
  const length =
    text.length +
    references.reduce((n, v) => n + v.title.length + 6 + v.body.length + 2 * v.body.split('\n').length + 2, 0) -
    (text || !references.length ? 0 : 2);
  const canSend =
    length <= 30000 && available && (!running || independent) && (!!text.trim() || hasFiles || references.length > 0);
  function patch(changes: Partial<Pane>) {
    setPanes((all) => all.map((p) => (p.key === key ? { ...p, ...changes } : p)));
  }
  useLayoutEffect(() => {
    if (central) setIndex({ questions, current, jump });
    const selection = window.getSelection();
    if (place === 'rest' && selection && main?.contains(selection.anchorNode)) selection.removeAllRanges();
  }, [central, place, questions, current]);
  useLayoutEffect(() => {
    if (switching === undefined || page?.leafId === undefined || switching === page.leafId) return;
    setSwitching(undefined);
    bottom();
    prompt.current?.focus({ preventScroll: true });
  }, [switching, page?.leafId]);
  useEffect(() => {
    if (!pane.locate || !page || problem || syncing || !main || !central) return;
    const node = pane.locate;
    const owner = page.parts.find((p) => p.readings?.some((r) => r.node === node));
    const merged = Array.from(main.querySelectorAll<HTMLElement>('[data-sources]')).find((el) =>
      el.dataset.sources?.split(' ').includes(node)
    );
    const row = merged ?? main.querySelector<HTMLElement>(`[data-message="${CSS.escape(owner?.messageId ?? node)}"]`);
    patch({ locate: undefined });
    if (!row)
      return void act(async () => {
        throw new Error('来源消息已不在当前路径中。');
      });
    row.scrollIntoView({ block: 'center' });
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
      row.animate([{ background: '#e2ecd9' }, { background: 'transparent' }], 1200);
  }, [pane.locate, page?.id, main, central, syncing]);
  function explore(target: Place, quote?: string, node = page?.leafId, question?: string) {
    if (!id || !node) return;
    if (problem || syncing)
      return void act(async () => {
        throw new Error('请等待对话重新连接。');
      });
    add(target, { origin: { parent: id, node }, quote, question, model: settings?.chat });
    window.getSelection()?.removeAllRanges();
  }
  function selectModel(model: ChatChoice) {
    if (!id && !origin) void act(async () => update(await api.saveSettings({ kind: 'model', value: model })));
    else patch({ model });
    prompt.current?.focus({ preventScroll: true });
  }
  function attach(pick: () => InputFile[] | Promise<InputFile[]>) {
    if (!available) return;
    void act(async () => {
      const photos: File[] = [];
      const docs: LocalDocument[] = [];
      for (const file of groupVolumes(await pick())) {
        if (file instanceof File && /^image\/(png|jpeg|gif|webp)$/.test(file.type)) photos.push(file);
        else {
          if (docs.length + documents.length >= attachmentLimit())
            throw new Error(`每条消息最多添加 ${attachmentLimit()} 份资料。`);
          docs.push(await prepareDocument(file));
        }
      }
      await composer.addAttachments(photos, docs);
      prompt.current?.focus({ preventScroll: true });
    });
  }
  async function send(input = text) {
    if (!available || (running && !independent) || (!input.trim() && !hasFiles && !references.length)) return;
    const chat = settings?.chat;
    if (!chat) return setPanel('chat');
    const relay = /^(?:\/handoff|(?:请|帮我)?生成(?:一份)?接力)(?:[\s：:]+([\s\S]*))?$/i.exec(input.trim());
    if (relay) {
      if (!id || !page?.leafId || hasFiles || references.length)
        return void act(async () => {
          throw new Error('请在已有对话中单独使用接力指令。');
        });
      const node = [...page.parts].reverse().find((p) => p.type !== 'error' && p.messageId)?.messageId;
      if ((await relays.generate(node, '', relay[1])) && prompt.current?.value === input) composer.clearCommand(input);
      return;
    }
    await act(async () => {
      const side = /^\/side(?:\s+([\s\S]*))?$/i.exec(input.trim());
      if (side) {
        if (!id || !page?.leafId) throw new Error('请先选择已有对话。');
        if (hasFiles || quotes.length) throw new Error('请在侧边对话中添加附件或引用。');
        explore('right', pane.quote, page.leafId, side[1]);
        composer.sent();
        patch({ quote: undefined });
        return;
      }
      if (running) throw new Error('请等待当前回复完成。');
      if (images.length > maxImages) throw new Error(`每条消息最多发送 ${maxImages} 张图片。`);
      const cited = references.map((v) => '【引用：' + v.title + '】\n' + v.body.replace(/^/gm, '> '));
      const body = [...cited, input].filter(Boolean).join('\n\n');
      if (references.some((v) => !v.body.trim())) throw new Error('请移除空引用或填写引用内容。');
      if (body.length > 30000) throw new Error('正文与引用合计不能超过 30000 个字符，请减少引用或分段发送。');
      const assets = references.flatMap((v) =>
        Array.from(v.body.matchAll(/!\[[^\]]*\]\(\/api\/images\/([a-f0-9]{64}\.(?:png|jpg|webp|gif))\)/g), (m) => m[1])
      );
      const saved = [...new Set([...(await storeImages(images)), ...assets])];
      if (saved.length > maxImages) throw new Error('引用与附件中的图片合计不能超过 6 张。');
      const attached = [
        ...new Map(
          [
            ...(await storeDocuments(documents)),
            ...quotes.flatMap((m) => (m.original?.document ? [m.original.document] : [])),
          ].map((d) => [d.id, d])
        ).values(),
      ];
      if (attached.length > attachmentLimit()) throw new Error(`每条消息最多发送 ${attachmentLimit()} 份资料。`);
      const payload = {
        chat,
        text: body,
        images: saved,
        documents: attached,
        access: id ? undefined : tools.newAccess,
      };
      if (origin && !id) {
        const title = (input.trim() || pane.quote || attached[0]?.name || '图片追问').slice(0, 36);
        const branch = await request<Branch & { recovered?: boolean }>('branches', {
          ...origin,
          id: key,
          title,
          first: payload,
        }).catch((e) => {
          created();
          throw e;
        });
        created();
        patch({ id: branch.session, model: chat, origin: undefined, question: undefined });
        tools.clearNewAccess();
        if (branch.recovered) {
          composer.moveTo(branch.session);
          throw new Error('已恢复分支，未重复发送。请核对最新消息后处理草稿。');
        }
        composer.sent();
        clearReferences();
        patch({ quote: undefined });
        return;
      }
      const result = await api.send({ ...payload, id, leafId: page?.leafId });
      composer.sent();
      clearReferences();
      tools.clearNewAccess();
      patch({ id: result.id, model: chat, origin: undefined, question: undefined, quote: undefined });
      bottom();
      if (!id)
        setPage({
          id: result.id,
          run: result.run,
          access: result.access,
          parts: [
            { type: 'user', text: body || (attached.length ? '请阅读附件。' : ''), images: saved, documents: attached },
          ],
          pending: null,
          text: '',
        });
    });
  }
  useEffect(() => {
    if (auto.current && available && pane.question) {
      auto.current = false;
      composer.change(pane.question);
      void send(pane.question);
    }
  }, [available, pane.question]);
  function confirmRewind() {
    if (!id || !rewind || running || busy || problem) return;
    const { message, messageId, leafId } = rewind;
    setRewind(undefined);
    void act(async () => {
      const token = await composer.prepareRewind(message, leafId);
      try {
        await api.message(id, { action: 'rewind', messageId, leafId, token });
      } catch (err) {
        if (err instanceof ApiError && err.status < 500) composer.rejectRewind(token);
        throw err;
      }
      setSwitching(leafId);
    });
  }
  function undoRewind() {
    if (!id || !page?.recovery || page.leafId === undefined || running || busy) return;
    const { token } = page.recovery;
    const from = page.leafId;
    void act(async () => {
      await api.message(id, { action: 'undo', token });
      setSwitching(from);
    });
  }
  // 首发响应丢失时，目录中的运行记录也能把临时窗口接回原分支。
  useEffect(() => {
    if (!origin || id || busy || !actionError) return;
    const session = 'fork-' + key;
    const entry = items.find((item) => item.id === session);
    if (!entry || (!entry.runId && !branches.some((b) => b.session === session))) return;
    composer.moveTo(session);
    patch({ id: session, origin: undefined, question: undefined });
  }, [items, branches, origin, id, busy, actionError]);
  const writing = !!(id || origin);
  const [confirmClose, setConfirmClose] = useState(false);
  const hasDraft = Boolean(text || hasFiles || quotes.length);
  function close() {
    if (busy) return;
    if (hasDraft || pane.quote || relays.busy) setConfirmClose(true);
    else discard();
  }
  function dismiss(keep: boolean) {
    const home = box('center');
    setPanes((all) => {
      if (!split.count) {
        const next = arrange(all, key, { place: 'rest', parked: true }, home);
        return keep ? next : next.filter((p) => p.key !== key);
      }
      const next = all
        .filter((p) => keep || p.key !== key)
        .map((p): Pane => {
          if (p.key === key) return { ...p, place: 'rest', parked: true };
          if (central && p.key === split.successor) return { ...p, place: 'center', parked: false };
          return p;
        });
      if (central && !split.successor) {
        const blank = next.find((p) => !p.id && !p.origin);
        if (!blank) return [...next, home];
        return next.map((p) => (p === blank ? { ...p, place: 'center' } : p));
      }
      return next;
    });
    split.remove(key);
  }
  function discard() {
    dismiss(false);
    setQuotes((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }
  if (place === 'rest') return null;
  return (
    <TransferContext.Provider value={transfer}>
      <AnimatePresence>
        {confirmClose && (
          <CloseWindowDialog
            draft={hasDraft}
            selection={!!pane.quote}
            generating={!!relays.busy}
            cancel={() => setConfirmClose(false)}
            park={() => {
              setConfirmClose(false);
              dismiss(true);
            }}
            discard={discard}
          />
        )}
      </AnimatePresence>
      <Frame
        pane={pane}
        move={move}
        close={!central || writing ? close : undefined}
        title={
          !writing && !central
            ? '新对话'
            : writing && (
                <BranchMenu
                  archive={archive}
                  pane={pane}
                  panes={panes}
                  branches={branches}
                  items={items}
                  open={open}
                  unread={unread}
                />
              )
        }
        controls={
          <>
            {central && (id || !!split.count) && <SplitPicker split={split} />}
            {id && !split.count && (
              <>
                <button
                  title="浮窗追问"
                  aria-label="浮窗追问"
                  disabled={!page?.leafId || syncing}
                  onClick={() => explore('float')}
                >
                  <MessageSquarePlus />
                </button>
                <button
                  title="侧边探索 · /side"
                  aria-label="侧边探索"
                  disabled={!page?.leafId || syncing}
                  onClick={() => explore('right')}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                    <rect x="2" y="3" width="20" height="18" rx="3" />
                    <path d="M13 3v18M15 12h5m-2.5-2.5v5" />
                  </svg>
                </button>
              </>
            )}
            {id && !!split.count && (
              <button
                title="分屏追问"
                aria-label="分屏追问"
                disabled={!page?.leafId || syncing}
                onClick={() => explore('float')}
              >
                <MessageSquarePlus />
              </button>
            )}
          </>
        }
      >
        <div className={`studio ${writing ? 'writing' : 'blank'}`} data-window={key} data-session={id}>
          {id && (
            <div className="pane-reading">
              {(!central || !!split.count) && questions.length > 0 && (
                <MessageIndex
                  label={split.count ? '分屏对话轮次' : place === 'float' ? '浮窗对话轮次' : '侧边对话轮次'}
                  questions={questions}
                  current={current}
                  jump={jump}
                />
              )}
              <div ref={scroll} className="scroll">
                <main key={id} ref={setMain}>
                  {!page && !problem && (
                    <div role="status" className="status opening">
                      <Mark />
                      正在打开对话…
                    </div>
                  )}
                  {storageNotice && <p role="alert">{storageNotice}</p>}
                  {page && (
                    <Conversation
                      page={page}
                      main={main}
                      central={central}
                      settings={settings}
                      busy={busy}
                      disconnected={!!problem}
                      needsSetup={!!tools.missing}
                      fork={(node) => explore('right', undefined, node)}
                      rewind={setRewind}
                      approve={tools.approve}
                      explore={(quote) => explore('float', quote)}
                      relay={(node, selection) => relays.choose({ node, selection, instruction: '' })}
                      actions={(i, group) => relays.row(page, i, explore, group)}
                    />
                  )}
                </main>
              </div>
            </div>
          )}
          {origin && !id && (
            <div className="draft-origin">
              <small>接续对话</small>
              <strong>{items.find((i) => i.id === origin.parent)?.title}</strong>
            </div>
          )}
          <div
            className="dock"
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes(mime)) e.preventDefault();
            }}
            onDrop={(e) => {
              if (e.dataTransfer.types.includes(mime)) {
                e.preventDefault();
                transfer('quote', receive(e));
              }
            }}
          >
            {relays.status}
            {!writing && <Horizon />}
            {below && id && (
              <button className="icon tobottom" aria-label="回到底部" onClick={() => bottom(true)}>
                <ChevronDown />
              </button>
            )}
            {(error || problem) && (
              <p role="alert">
                {problem || error}
                {problem && <button onClick={retry}>重连</button>}
              </p>
            )}
            {page?.recovery && !running && (
              <UndoNotice
                key={page.recovery.token}
                recovery={page.recovery}
                disabled={busy || !!problem}
                undo={undoRewind}
              />
            )}
            <Quotes
              disabled={busy}
              values={references}
              hasSelection={hasSelection}
              change={(i, body) => {
                if (hasSelection && i === 0) return patch({ quote: body });
                setQuotes((prev) => ({
                  ...prev,
                  [key]: prev[key].map((v, j) => (j === i - Number(hasSelection) ? { ...v, body } : v)),
                }));
              }}
              remove={(i) => {
                if (hasSelection && i === 0) return patch({ quote: undefined });
                setQuotes((prev) => ({ ...prev, [key]: quotes.filter((_, j) => j !== i - Number(hasSelection)) }));
              }}
            />
            {length > 30000 && <p role="alert">超过消息上限 {length - 30000} 字，请缩短正文或展开引用删减。</p>}
            <Composer
              prompt={prompt}
              composer={composer}
              id={id}
              page={page}
              settings={settings}
              busy={busy}
              available={available}
              canSend={canSend}
              active={tools.active}
              choose={tools.choose}
              attach={attach}
              connect={() => setPanel('chat')}
              select={selectModel}
              send={() => void send()}
              stop={(run) =>
                void act(async () => {
                  await api.stop(run);
                })
              }
            />
          </div>
        </div>
        {selection && (
          <div
            className="selection-tools"
            style={{ left: selection.x, top: selection.y }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <button onClick={() => explore('float', selection.text)}>追问</button>
            <button onClick={() => explore('right', selection.text)}>侧边探索</button>
            <button
              onClick={() => {
                const node = selection.node ?? page?.leafId;
                if (node) relays.choose({ node, selection: selection.text, instruction: '' });
                window.getSelection()?.removeAllRanges();
              }}
            >
              接力
            </button>
            <button
              onClick={() => {
                transfer('collect', {
                  session: id,
                  node: selection.node,
                  title: selection.text.slice(0, 32),
                  body: selection.text,
                });
                window.getSelection()?.removeAllRanges();
              }}
            >
              收藏
            </button>
          </div>
        )}
        <AnimatePresence mode="wait">
          {rewind ? (
            <RewindDialog
              key="rewind"
              message={rewind.message}
              close={() => setRewind(undefined)}
              disabled={busy || !!running || !!problem}
              confirm={confirmRewind}
            />
          ) : (
            panel &&
            settings && (
              <SettingsPanel
                key={panel}
                settings={settings}
                initial={panel}
                close={() => {
                  tools.cancelSetup();
                  setPanel(undefined);
                }}
                update={(next) => {
                  update(next);
                  tools.configured(next);
                }}
                readOnlyChannel={page?.pending?.toolName === 'web_read' && tools.missing === 'search'}
              />
            )
          )}
        </AnimatePresence>
      </Frame>
    </TransferContext.Provider>
  );
}
