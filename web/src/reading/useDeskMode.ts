import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { useRemembered } from '../workbench/windowMemory.tsx';
import type { Card } from './Clip.tsx';
import type { useCards } from './useCards.ts';

const narrow = matchMedia('(max-width: 680px)');
export type Mode = 'library' | 'board' | 'overview';
type Desk = ReturnType<typeof useCards>;
type Hosts = { tools: HTMLElement; panel: HTMLElement };

function focusCard(node: HTMLElement, reduced: boolean) {
  if (!node.getClientRects().length)
    node.closest('.photo-grid')?.querySelector<HTMLButtonElement>('.more-photos')?.click();
  requestAnimationFrame(() => {
    if (!node.isConnected) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
    if (reduced) return;
    node.animate(
      [
        { boxShadow: '0 0 0 3px #54816da6, 0 0 0 9px #54816d14', offset: 0 },
        { boxShadow: '0 0 0 3px #54816da6, 0 0 0 9px #54816d14', offset: 0.55 },
        { boxShadow: '0 0 0 3px transparent, 0 0 0 9px transparent' },
      ],
      { duration: 1450 }
    );
  });
}

function useShelf(hosts: Hosts | undefined, shelf: boolean, full: boolean) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!shelf || !hosts) return;
    const workspace = hosts.panel.closest<HTMLElement>('.workspace')!;
    const covered = workspace.querySelectorAll<HTMLElement>(':scope > .canvas[data-active], :scope > .message-index');
    function syncFocus() {
      const coversWorkspace = full || narrow.matches;
      covered.forEach((node) => {
        node.inert = coversWorkspace;
      });
      if (coversWorkspace && !document.querySelector('dialog[open]') && !panel.current?.contains(document.activeElement)) {
        panel.current?.querySelector<HTMLElement>('.desk-tabs [aria-pressed=true]')?.focus({ preventScroll: true });
      }
    }
    syncFocus();
    narrow.addEventListener('change', syncFocus);
    return () => {
      narrow.removeEventListener('change', syncFocus);
      covered.forEach((node) => {
        node.inert = node.hidden;
      });
    };
  }, [shelf, full, hosts]);
  return panel;
}

export function useDeskMode(
  active: boolean,
  { pins, sources, toggle: togglePin, report }: Desk,
  reveal: (id: string) => void
) {
  const [mode, setMode] = useRemembered<Mode | null>('mode', null);
  const [wide, setWide] = useRemembered('wide', false);
  const [returnToBoard, resumeBoard] = useRemembered('returnToBoard', false);
  const [preview, setPreview] = useState<string>();
  const [slots, setSlots] = useState<Hosts>();
  const [target, setTarget] = useState<Pick<Card, 'session' | 'id'>>();
  const reduced = useReducedMotion();
  const hosts = active ? slots : undefined;
  const board = mode === 'board';
  const overview = mode === 'overview';
  const shelf = mode === 'library' || overview;
  const full = wide || overview;
  const panel = useShelf(hosts, shelf, full);

  useLayoutEffect(() => {
    if (active) {
      setSlots({ tools: document.getElementById('desk-tools')!, panel: document.getElementById('desk-slot')! });
    } else {
      setTarget(undefined);
      setPreview(undefined);
    }
  }, [active]);

  function toggle(id: string) {
    if (togglePin(id)) {
      setPreview(undefined);
      if (mode === 'library') resumeBoard(true);
      else if (!overview) setMode('board');
    } else if (pins.length === 1 && pins[0] === id) {
      resumeBoard(false);
      if (board || overview) close();
    }
  }
  function showLibrary() {
    resumeBoard(board || overview);
    setWide(false);
    setMode('library');
  }
  function close() {
    const resume = mode === 'library' && returnToBoard && pins.length > 0;
    if (!document.querySelector('dialog[open]')) {
      hosts?.tools
        .querySelector<HTMLElement>(resume ? '.board-trigger' : '[aria-expanded=true]')
        ?.focus({ preventScroll: true });
    }
    setMode(resume ? 'board' : null);
    setWide(false);
  }
  function locate({ session, id }: Card) {
    report('');
    setPreview(undefined);
    setMode(null);
    setWide(false);
    setTarget({ session, id });
    reveal(session);
  }

  // 来源窗口恢复和面板退场的先后顺序不固定。等两者都完成后再从新正文找节点。
  function finishJump() {
    if (!target || !hosts || panel.current || document.querySelector('dialog.card-preview[open]')) return;
    const source = sources.get(target.session);
    if (!source) return;
    setTarget(undefined);
    const id = source.aliases.get(target.id) ?? target.id;
    const node = source.main.querySelector<HTMLElement>(`[data-clip="${CSS.escape(id)}"]`);
    if (node) focusCard(node, !!reduced);
    else report('原文已不在当前对话路径中。');
  }
  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(finishJump);
    return () => cancelAnimationFrame(frame);
  }, [target, sources, hosts]);
  useEffect(() => {
    if (!mode || !hosts) return;
    function escape(e: KeyboardEvent) {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        document.querySelector('dialog[open], .model-picker, .export-bar')
      )
        return;
      if (overview) setMode('board');
      else close();
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [mode, hosts, pins.length, returnToBoard]);
  return {
    mode,
    setMode,
    wide,
    setWide,
    preview,
    setPreview,
    hosts,
    panel,
    reduced,
    board,
    shelf,
    overview,
    full,
    toggle,
    showLibrary,
    close,
    locate,
    finishJump,
  };
}
