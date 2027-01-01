import { Activity, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { AnimatePresence } from 'motion/react';
import { ChevronDown, MessageSquarePlus } from 'lucide-react';
import { SplitPicker } from './workbench/SplitPicker.tsx';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';
import type { Page } from '@shared/chat/events.ts';
import { api } from './api/index.ts';
import { Mark } from './ui/Mark.tsx';
import { MessageIndex } from './navigation/Navigation.tsx';
import { useHistory } from './navigation/useHistory.ts';
import { SettingsPanel, type Panel } from './settings/SettingsPanel.tsx';
import { Composer } from './chat/Composer.tsx';
import { Conversation } from './chat/Conversation.tsx';
import { Horizon } from './home/Horizon.tsx';
import { RewindDialog } from './chat/RewindDialog.tsx';
import { UndoNotice } from './chat/UndoNotice.tsx';
import type { InputFile } from './workbench/documents.ts';
import { useComposer } from './chat/useComposer.ts';
import { attachFiles, prepareMessage, createBranch } from './chat/sendMessage.ts';
import { useRewind } from './chat/useRewind.ts';
import { useWindowClose } from './chat/useWindowClose.ts';
import { usePage } from './chat/usePage.ts';
import { useReadingPosition } from './chat/useReadingPosition.ts';
import { useToolAccess } from './chat/useToolAccess.ts';
import {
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
  active: boolean;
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

function windowSettings(chosen: Pane['model'], global: Settings | undefined) {
  return chosen &&
    global &&
    global.chatChannels.some((c) => c.id === chosen.channelId && c.models.includes(chosen.model))
    ? { ...global, chat: chosen }
    : global;
}

function usePaneLifecycle({
  pane,
  setPanes,
  branches,
  quotes,
  dirty,
  patch,
}: Pick<WindowProps, 'pane' | 'setPanes' | 'branches' | 'quotes'> & {
  dirty: boolean;
  patch: (changes: Partial<Pane>) => void;
}) {
  const { id, key, place } = pane;
  useLayoutEffect(() => {
    if (dirty !== !!pane.dirty) patch({ dirty });
  }, [dirty]);
  useEffect(() => {
    if (place !== 'rest' || !id || dirty || quotes.length || pane.parked || branches.some((b) => b.session === id))
      return;
    setPanes((all) => all.filter((p) => p.key !== key || p.place !== 'rest' || !!p.parked || !!p.dirty));
  }, [place, id, dirty, quotes.length, pane.parked, branches]);
}

function useMessageLocation(
  pane: Pane,
  page: Page | undefined,
  main: HTMLElement | null,
  disconnected: boolean,
  syncing: boolean,
  patch: (changes: Partial<Pane>) => void,
  act: ReturnType<typeof useRewind>['act']
) {
  const central = pane.place === 'center';
  useEffect(() => {
    if (!pane.locate || !page || disconnected || syncing || !main || !central) return;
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
}

type Submission = Pick<WindowProps, 'pane' | 'quotes' | 'created' | 'settings'> & {
  page?: Page;
  setPage: ReturnType<typeof usePage>['setPage'];
  composer: ReturnType<typeof useComposer>;
  tools: ReturnType<typeof useToolAccess>;
  relays: ReturnType<typeof useRelays>;
  act: ReturnType<typeof useRewind>['act'];
  prompt: React.RefObject<HTMLTextAreaElement | null>;
  references: Material[];
  available: boolean;
  hasFiles: boolean;
  explore: (target: Place, quote?: string, node?: string, question?: string) => void;
  patch: (changes: Partial<Pane>) => void;
  clearReferences: () => void;
  bottom: () => void;
  connect: () => void;
};

function useChatSubmission({
  pane,
  page,
  composer,
  tools,
  act,
  quotes,
  references,
  available,
  hasFiles,
  settings,
  relays,
  prompt,
  patch,
  explore,
  bottom,
  setPage,
  created,
  clearReferences,
  connect,
}: Submission) {
  const { id, key, origin } = pane;
  const { text } = composer;
  const auto = useRef(!!pane.question);
  const running = page?.run;
  const independent = /^\/(?:side|handoff)(?:\s|$)/i.test(text.trim());
  const length =
    text.length +
    references.reduce((n, v) => n + v.title.length + 6 + v.body.length + 2 * v.body.split('\n').length + 2, 0) -
    (text || !references.length ? 0 : 2);
  const canSend =
    length <= 30000 && available && (!running || independent) && (!!text.trim() || hasFiles || references.length > 0);
  async function submit(input: string, chat: ChatChoice) {
    if (running) throw new Error('请等待当前回复完成。');
    const {
      text: body,
      images: saved,
      documents: attached,
    } = await prepareMessage(input, references, quotes, composer);
    const payload = {
      chat,
      text: body,
      images: saved,
      documents: attached,
      access: id ? undefined : tools.newAccess,
    };
    if (origin && !id) {
      const title = (input.trim() || pane.quote || attached[0]?.name || '图片追问').slice(0, 36);
      const branch = await createBranch(origin, key, title, payload, created);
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
  }

  async function send(input = text) {
    if (!available || (running && !independent) || (!input.trim() && !hasFiles && !references.length)) return;
    const chat = settings?.chat;
    if (!chat) return connect();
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
      await submit(input, chat);
    });
  }
  useEffect(() => {
    if (auto.current && available && pane.question) {
      auto.current = false;
      composer.change(pane.question);
      patch({ question: undefined });
      void send(pane.question);
    }
  }, [available, pane.question]);
  return { canSend, length, send };
}

function WindowControls({
  pane,
  split,
  disabled,
  explore,
}: Pick<WindowProps, 'pane' | 'split'> & { disabled: boolean; explore: (target: Place) => void }) {
  const { id, place } = pane;
  const central = place === 'center';
  const label = split.count ? '分屏追问' : '浮窗追问';
  return (
    <>
      {central && (id || !!split.count) && <SplitPicker split={split} />}
      {id && (
        <button title={label} aria-label={label} disabled={disabled} onClick={() => explore('float')}>
          <MessageSquarePlus />
        </button>
      )}
      {id && !split.count && (
        <button title="侧边探索 · /side" aria-label="侧边探索" disabled={disabled} onClick={() => explore('right')}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <rect x="2" y="3" width="20" height="18" rx="3" />
            <path d="M13 3v18M15 12h5m-2.5-2.5v5" />
          </svg>
        </button>
      )}
    </>
  );
}

function useBranchRecovery({
  pane,
  items,
  branches,
  composer,
  patch,
  busy,
  actionError,
}: Pick<WindowProps, 'pane' | 'items' | 'branches'> &
  Pick<Submission, 'composer' | 'patch'> & { busy: boolean; actionError?: string }) {
  const { id, origin, key } = pane;
  // 首发响应丢失时，目录中的运行记录也能把临时窗口接回原分支。
  useEffect(() => {
    if (!origin || id || busy || !actionError) return;
    const session = 'fork-' + key;
    const entry = items.find((item) => item.id === session);
    if (!entry || (!entry.runId && !branches.some((b) => b.session === session))) return;
    composer.moveTo(session);
    patch({ id: session, origin: undefined, question: undefined });
  }, [items, branches, origin, id, busy, actionError]);
}

function ReadingPane({
  id,
  place,
  split,
  reading,
  setMain,
  main,
  page,
  problem,
  storageNotice,
  settings,
  busy,
  tools,
  relays,
  explore,
  setRewind,
}: Pick<WindowProps, 'split' | 'settings'> &
  Pick<Submission, 'tools' | 'relays' | 'explore' | 'page'> & {
    id: string;
    place: Place;
    reading: ReturnType<typeof useReadingPosition>;
    main: HTMLElement | null;
    setMain: (node: HTMLElement | null) => void;
    problem?: string;
    storageNotice?: string;
    busy: boolean;
    setRewind: ReturnType<typeof useRewind>['setRewind'];
  }) {
  const { scroll, questions, current, jump } = reading;
  const central = place === 'center';
  return (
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
  );
}

function SelectionTools({
  selection,
  explore,
  page,
  relays,
  transfer,
  id,
}: Pick<Submission, 'explore' | 'page' | 'relays'> & {
  selection: NonNullable<ReturnType<typeof useSelection>>;
  transfer: Transfer;
  id?: string;
}) {
  function transferSelection(kind: 'quote' | 'collect') {
    transfer(kind, {
      session: id,
      node: selection.node,
      title: selection.text.slice(0, 32),
      body: selection.text,
    });
    window.getSelection()?.removeAllRanges();
  }
  return (
    <div
      className="selection-tools"
      style={{ left: selection.x, top: selection.y }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button onClick={() => explore('float', selection.text)}>追问</button>
      <button onClick={() => explore('right', selection.text)}>侧边探索</button>
      <button onClick={() => transferSelection('quote')}>引用</button>
      <button
        onClick={() => {
          const node = selection.node ?? page?.leafId;
          if (node) relays.choose({ node, selection: selection.text, instruction: '' });
          window.getSelection()?.removeAllRanges();
        }}
      >
        接力
      </button>
      <button onClick={() => transferSelection('collect')}>收藏</button>
    </div>
  );
}

function DraftNotices({
  error,
  problem,
  retry,
  page,
  busy,
  undoRewind,
}: {
  error?: string;
  problem?: string;
  retry: () => void;
  page?: Page;
  busy: boolean;
  undoRewind: () => void;
}) {
  return (
    <>
      {(error || problem) && (
        <p role="alert">
          {problem || error}
          {problem && <button onClick={retry}>重连</button>}
        </p>
      )}
      {page?.recovery && !page.run && (
        <UndoNotice key={page.recovery.token} recovery={page.recovery} disabled={busy || !!problem} undo={undoRewind} />
      )}
    </>
  );
}

function DraftQuotes({
  busy,
  quotes,
  setQuotes,
  pane,
  references,
  patch,
}: Pick<WindowProps, 'quotes' | 'setQuotes' | 'pane'> & Pick<Submission, 'references' | 'patch'> & { busy: boolean }) {
  const { key } = pane;
  const hasSelection = pane.quote !== undefined;
  return (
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
  );
}

function useChatSession({
  active,
  pane,
  settings: global,
  branches,
  quotes,
  setQuotes,
  setPanes,
  items,
  add,
  created,
  update,
  setIndex,
}: WindowProps) {
  const { id, key, origin, place } = pane;
  const central = place === 'center';
  const [panel, setPanel] = useState<Panel>();
  const [main, setMain] = useState<HTMLElement | null>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const settings = windowSettings(pane.model, global);
  const visible = active && place !== 'rest';
  const { page, setPage, updateAccess, problem, retry, storageNotice, syncing } = usePage(
    id,
    visible,
    place !== 'rest'
  );
  const reading = useReadingPosition(id, page?.parts, visible ? place : 'rest', syncing);
  const { questions, current, jump, bottom } = reading;
  const selection = useSelection(main);
  const relays = useRelays(id, settings?.chat, visible);
  const hasSelection = pane.quote !== undefined;
  const references = [...(hasSelection ? [{ title: '选段', body: pane.quote! }] : []), ...quotes];
  function clearReferences() {
    setQuotes((prev) => ({ ...prev, [key]: (prev[key] ?? []).filter((v) => !quotes.includes(v)) }));
  }
  const composer = useComposer(id ?? key, key, syncing ? undefined : page);
  const {
    busy,
    act,
    error: actionError,
    rewind,
    setRewind,
    confirmRewind,
    undoRewind,
  } = useRewind(key, id, page, composer, !!problem, bottom, prompt);
  const tools = useToolAccess({ id, page, settings, configure: setPanel, updateAccess, act });
  const { text, images, documents } = composer;
  const hasFiles = !!(images.length || documents.length);
  const dirty = Boolean(text || hasFiles || relays.busy || busy || pane.quote);
  usePaneLifecycle({ pane, setPanes, branches, quotes, dirty, patch });
  const pending = Boolean(busy || relays.busy);
  useLayoutEffect(() => {
    if (pending !== !!pane.pending) patch({ pending });
  }, [pending]);
  const error = actionError || composer.notice;
  const running = page?.run;
  const available = visible && !!settings && !syncing && !problem && !busy && (!id || !!page);
  const { canSend, length, send } = useChatSubmission({
    pane,
    page,
    composer,
    tools,
    act,
    quotes,
    references,
    available,
    hasFiles,
    settings,
    relays,
    prompt,
    patch,
    explore,
    bottom,
    setPage,
    created,
    clearReferences,
    connect: () => setPanel('chat'),
  });
  function patch(changes: Partial<Pane>) {
    setPanes((all) => all.map((p) => (p.key === key ? { ...p, ...changes } : p)));
  }
  useLayoutEffect(() => {
    if (active && central) setIndex({ questions, current, jump });
    const selection = window.getSelection();
    if (place === 'rest' && selection && main?.contains(selection.anchorNode)) selection.removeAllRanges();
  }, [active, central, place, questions, current]);
  useMessageLocation(pane, page, main, !active || !!problem, syncing, patch, act);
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
      await attachFiles(pick, composer);
      prompt.current?.focus({ preventScroll: true });
    });
  }
  useBranchRecovery({ pane, items, branches, composer, patch, busy, actionError });
  return {
    panel,
    setPanel,
    main,
    setMain,
    prompt,
    settings,
    page,
    problem,
    retry,
    storageNotice,
    syncing,
    reading,
    selection,
    relays,
    references,
    composer,
    busy,
    act,
    rewind,
    setRewind,
    confirmRewind,
    undoRewind,
    tools,
    error,
    running,
    available,
    canSend,
    length,
    send,
    patch,
    explore,
    selectModel,
    attach,
    hasDraft: Boolean(text || hasFiles || quotes.length),
  };
}

type ChatSession = ReturnType<typeof useChatSession>;
function ChatDock({
  session,
  pane,
  quotes,
  setQuotes,
  transfer,
}: Pick<WindowProps, 'pane' | 'quotes' | 'setQuotes' | 'transfer'> & { session: ChatSession }) {
  const { id, origin } = pane;
  const busy = session.busy || session.syncing;
  const {
    relays,
    reading: { below, bottom },
    error,
    problem,
    retry,
    page,
    undoRewind,
    references,
    patch,
    length,
    prompt,
    composer,
    settings,
    available,
    canSend,
    tools,
    attach,
    setPanel,
    selectModel,
    send,
    act,
  } = session;
  const writing = !!(id || origin);
  return (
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
      <DraftNotices error={error} problem={problem} retry={retry} page={page} busy={busy} undoRewind={undoRewind} />
      <DraftQuotes
        busy={busy}
        quotes={quotes}
        setQuotes={setQuotes}
        pane={pane}
        references={references}
        patch={patch}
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
  );
}

function WindowDialogs({ session, update }: { session: ChatSession; update: WindowProps['update'] }) {
  const { rewind, setRewind, confirmRewind, busy, running, problem, panel, settings, tools, setPanel, page } = session;
  return (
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
  );
}

export function ChatWindow(props: WindowProps) {
  const {
    split,
    archive,
    quotes,
    setQuotes,
    transfer,
    pane,
    panes,
    setPanes,
    branches,
    items,
    unread,
    update,
    move,
    open,
  } = props;
  const { id, key, origin, place } = pane;
  const central = place === 'center';
  const session = useChatSession(props);
  const {
    hasDraft,
    busy,
    relays,
    page,
    syncing,
    explore,
    reading,
    setMain,
    main,
    problem,
    storageNotice,
    settings,
    tools,
    setRewind,
    selection,
  } = session;
  const writing = !!(id || origin);
  const { confirmClose, close, discard, cancel, park } = useWindowClose({
    pane,
    split,
    setPanes,
    setQuotes,
    busy,
    hasDraft,
    generating: !!relays.busy,
  });
  if (place === 'rest') return null;
  return (
    <Activity mode={props.active ? 'visible' : 'hidden'}>
      <TransferContext.Provider value={transfer}>
        <AnimatePresence>
          {confirmClose && (
            <CloseWindowDialog
              draft={hasDraft}
              selection={!!pane.quote}
              generating={!!relays.busy}
              cancel={cancel}
              park={park}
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
            <WindowControls pane={pane} split={split} disabled={!page?.leafId || !!syncing} explore={explore} />
          }
        >
          <div className={`studio ${writing ? 'writing' : 'blank'}`} data-window={key} data-session={id}>
            {id && (
              <ReadingPane
                id={id}
                place={place}
                split={split}
                reading={reading}
                setMain={setMain}
                main={main}
                page={page}
                problem={problem}
                storageNotice={storageNotice}
                settings={settings}
                busy={busy || syncing}
                tools={tools}
                relays={relays}
                explore={explore}
                setRewind={setRewind}
              />
            )}
            {origin && !id && (
              <div className="draft-origin">
                <small>接续对话</small>
                <strong>{items.find((i) => i.id === origin.parent)?.title}</strong>
              </div>
            )}
            <ChatDock session={session} pane={pane} quotes={quotes} setQuotes={setQuotes} transfer={transfer} />
          </div>
          {selection && (
            <SelectionTools
              selection={selection}
              explore={explore}
              page={page}
              relays={relays}
              transfer={transfer}
              id={id}
            />
          )}
          <WindowDialogs session={session} update={update} />
        </Frame>
      </TransferContext.Provider>
    </Activity>
  );
}
