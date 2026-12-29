import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown } from 'lucide-react';
import { maxImages, type ChatChoice, type Settings } from '../../shared/contracts.ts';
import { api, ApiError, describe } from './api.ts';
import { Mark } from './ui/Mark.tsx';
import { Navigation } from './navigation/Navigation.tsx';
import { SettingsPanel, type Panel } from './settings/SettingsPanel.tsx';
import { Composer } from './chat/Composer.tsx';
import { Conversation, type RewindTarget } from './chat/Conversation.tsx';
import { Horizon } from './home/Horizon.tsx';
import { RewindDialog } from './chat/RewindDialog.tsx';
import { UndoNotice } from './chat/UndoNotice.tsx';
import { storeImages, useComposer } from './chat/useComposer.ts';
import { usePage } from './chat/usePage.ts';
import { useReadingPosition } from './chat/useReadingPosition.ts';
import { useDraftAction } from './chat/useDraftAction.ts';
import { useToolAccess } from './chat/useToolAccess.ts';

export function App() {
  const [settings, setSettings] = useState<Settings>();
  const [panel, setPanel] = useState<Panel>();
  const [rewind, setRewind] = useState<RewindTarget>();
  const [id, setId] = useState<string | undefined>(() => history.state?.talkRewind);
  const [switching, setSwitching] = useState<{ id: string; from: string | null }>();
  const [settingsError, setSettingsError] = useState('');
  const prompt = useRef<HTMLTextAreaElement>(null);
  const focusAfterExit = useRef(false);
  const returnToMessage = useRef(false);
  const selected = useRef<string | undefined>(id);
  const { page, setPage, updateAccess, problem, retry, storageNotice } = usePage(id);
  const { scroll, questions, current, below, jump, bottom } = useReadingPosition(id, page?.parts);
  const draftKey = id ?? 'new';
  const branchPending = !!switching && switching.id === id && switching.from === page?.leafId;
  const { busy, act, error: actionError } = useDraftAction(draftKey, branchPending);
  const tools = useToolAccess({ id, page, settings, configure: setPanel, updateAccess, act });
  const composer = useComposer(draftKey, page);
  const { text, images } = composer;
  const error = settingsError || actionError || composer.notice;
  const running = page?.run;
  const inputLocked = busy || (!!id && !page);
  const available = !!settings && !problem && !inputLocked;
  const canSend = available && !running && (!!text.trim() || images.length > 0);
  const close = () => {
    tools.cancelSetup();
    setPanel(undefined);
    setRewind(undefined);
  };

  function focusPrompt() {
    const field = prompt.current;
    if (!field || document.querySelector('dialog[open]')) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }
  // 切换请求和正文快照可能先后到达，等两者都完成才恢复输入。
  useLayoutEffect(() => {
    if (!switching) return;
    if (switching.id !== id) {
      setSwitching(undefined);
      return;
    }
    if (page?.leafId === undefined || switching.from === page.leafId) return;
    setSwitching(undefined);
    bottom();
    requestAnimationFrame(() => {
      if (selected.current === id) focusPrompt();
    });
  }, [id, switching, page?.leafId]);
  function cancelRewind() {
    returnToMessage.current = true;
    setRewind(undefined);
  }
  function afterExit() {
    if (returnToMessage.current) {
      returnToMessage.current = false;
      return;
    }
    if (panel || rewind) return;
    if (focusAfterExit.current || matchMedia('(pointer: fine)').matches) requestAnimationFrame(focusPrompt);
    focusAfterExit.current = false;
  }
  function updateSettings(next: Settings) {
    setSettings(next);
    tools.configured(next);
  }
  function selectModel(value: ChatChoice) {
    void act(async () => {
      setSettings(await api.saveSettings({ kind: 'model', value }));
      if (selected.current === id) prompt.current?.focus({ preventScroll: true });
    });
  }
  function open(next?: string) {
    close();
    selected.current = next;
    if (next !== id) {
      setPage(undefined);
      setId(next);
    } else if (next) {
      bottom(true);
      if (problem) retry();
    }
    if (!next) requestAnimationFrame(focusPrompt);
  }
  async function loadSettings() {
    setSettingsError('');
    try {
      const s = await api.settings();
      setSettings(s);
      if (!s.chat) setPanel('chat');
    } catch (e) {
      setSettingsError(describe(e));
    }
  }
  useEffect(() => {
    void loadSettings();
  }, []);
  function attach(files: File[]) {
    if (inputLocked || !files.length) return;
    void act(async () => {
      await composer.addImages(files);
      if (selected.current === id) prompt.current?.focus({ preventScroll: true });
    });
  }
  async function send() {
    if (!canSend) return;
    const chat = settings.chat;
    if (!chat) return setPanel('chat');
    await act(async () => {
      if (images.length > maxImages) throw new Error(`每条消息最多发送 ${maxImages} 张图片，请先移除部分图片。`);
      const saved = await storeImages(images);
      const result = await api.send({
        id,
        leafId: page?.leafId,
        chat,
        text,
        images: saved,
        access: id ? undefined : tools.newAccess,
      });
      composer.sent();
      if (!id) tools.clearNewAccess();
      if (selected.current !== id) return;
      bottom();
      if (!id) {
        selected.current = result.id;
        setId(result.id);
        setPage({
          id: result.id,
          run: result.run,
          access: result.access,
          parts: [{ type: 'user', text, images: saved }],
          pending: null,
          text: '',
        });
      }
    });
  }
  function fork(messageId: string) {
    if (!id) return;
    void act(async () => {
      const branch = await api.message(id, { action: 'fork', messageId });
      if (selected.current !== id) return;
      open(branch.id);
      requestAnimationFrame(focusPrompt);
    });
  }
  function confirmRewind() {
    if (!id || !rewind || running || busy || problem) return;
    const { message, messageId, leafId } = rewind;
    focusAfterExit.current = true;
    setRewind(undefined);
    void act(async () => {
      const token = await composer.prepareRewind(message, leafId);
      try {
        await api.message(id, { action: 'rewind', messageId, leafId, token });
      } catch (error) {
        // 服务明确拒绝才清理；断线时仍需凭快照确认操作结果。
        if (error instanceof ApiError && error.status < 500) composer.rejectRewind(token);
        throw error;
      }
      if (selected.current === id) setSwitching({ id, from: leafId });
    });
  }
  function undoRewind() {
    if (!id || !page?.recovery || page.leafId === undefined || running || busy) return;
    const { token } = page.recovery;
    const from = page.leafId;
    void act(async () => {
      await api.message(id, { action: 'undo', token });
      if (selected.current === id) setSwitching({ id, from });
    });
  }
  return (
    <div className="workspace">
      <Navigation
        id={id}
        questions={questions}
        current={current}
        jump={jump}
        open={open}
        settings={() => setPanel('menu')}
        disabled={!settings}
      />
      <div className={`studio ${id ? 'writing' : 'blank'}`}>
        {id && (
          <div ref={scroll} className="scroll">
            <main key={id}>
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
                  settings={settings}
                  busy={busy}
                  disconnected={!!problem}
                  needsSetup={!!tools.missing}
                  fork={fork}
                  rewind={setRewind}
                  approve={tools.approve}
                />
              )}
            </main>
          </div>
        )}
        <div className="dock">
          {!id && <Horizon />}
          <AnimatePresence>
            {below && id && (
              <motion.button className="icon tobottom" aria-label="回到底部" onClick={() => bottom(true)}
                initial={{ opacity: 0, y: 8, scale: .86 }} animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 5, scale: .92 }} transition={{ duration: .18 }}>
                <ChevronDown />
              </motion.button>
            )}
          </AnimatePresence>
          {(error || problem) && (
            <p role="alert">
              {problem && <span className="ink-faint" aria-hidden="true" />}
              {problem || error}{' '}
              {problem ? (
                <button onClick={retry}>重连</button>
              ) : (
                !settings && <button onClick={loadSettings}>重试</button>
              )}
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
            send={send}
            stop={(run) =>
              void act(async () => {
                await api.stop(run);
              })
            }
          />
        </div>
      </div>
      <AnimatePresence mode="wait" onExitComplete={afterExit}>
        {rewind ? (
          <RewindDialog
            key="rewind"
            message={rewind.message}
            close={cancelRewind}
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
              close={close}
              update={updateSettings}
              readOnlyChannel={page?.pending?.toolName === 'web_read' && tools.missing === 'search'}
            />
          )
        )}
      </AnimatePresence>
    </div>
  );
}
