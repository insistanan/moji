import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import {
  ArrowLeft,
  ArrowRight,
  Columns2,
  Columns3,
  Crosshair,
  Expand,
  Layers,
  LayoutGrid,
  List,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { useDialog } from '../ui/useDialog.ts';
import { Action, Controls, PinButton, RegisterContext, kinds, type Card, type Kind } from './Clip.tsx';
import { FloatingBoard } from './FloatingBoard.tsx';
import { useCards } from './useCards.ts';
import { useRemembered, useRememberedScroll } from '../workbench/windowMemory.tsx';

const narrow = matchMedia('(max-width: 1219px)');
type Mode = 'library' | 'board' | 'overview';

function focusCard(node: HTMLElement, reduced: boolean) {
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
}

function Caption({ card }: { card: Card }) {
  const [label, Icon] = kinds[card.kind];
  return (
    <div className="card-caption">
      <small>
        <Icon />
        {label}
        <i />第 {card.turn} 轮
      </small>
      <strong title={card.name}>{card.name}</strong>
    </div>
  );
}
const CardBody = memo(function CardBody({ card }: { card: Card }) {
  return <div className={`answer card-body body-${card.kind}`}>{card.children}</div>;
});
function Thumbnail({ card, locate }: { card: Card; locate: () => void }) {
  const { preview } = useContext(Controls)!;
  return (
    <motion.div
      layout="position"
      className="library-entry"
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.21 }}
    >
      <div className={`miniature mini-${card.kind}`} inert aria-hidden="true">
        <CardBody card={card} />
      </div>
      <Caption card={card} />
      <button
        type="button"
        className="inspect-entry"
        aria-label={`查看${card.name}`}
        onClick={() => preview(card.id)}
      />
      <div className="entry-actions">
        <Action icon={Crosshair} label="定位原文" onClick={locate} />
        <PinButton id={card.id} />
      </div>
    </motion.div>
  );
}

function Preview({ card, close, locate }: { card: Card; close: () => void; locate: () => void }) {
  const ref = useDialog();
  const present = useIsPresent();
  return (
    <motion.dialog
      ref={ref}
      className="card-preview"
      aria-label={card.name}
      data-leaving={!present}
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 6, scale: 0.99 }}
      transition={{ duration: present ? 0.26 : 0.16, ease: [0.2, 0.75, 0.25, 1] }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section className="desk-card" inert={!present}>
        <div className="card-top">
          <Caption card={card} />
          <Action icon={Crosshair} label="定位原文" onClick={locate} />
          <PinButton id={card.id} />
          <Action icon={X} label="关闭预览" onClick={close} />
        </div>
        <CardBody card={card} />
      </section>
    </motion.dialog>
  );
}

type DeskState = ReturnType<typeof useCards>;
function DeskTools({
  mode,
  cardCount,
  pinCount,
  close,
  showLibrary,
  showBoard,
  exportTool,
}: {
  mode: Mode | null;
  cardCount: number;
  pinCount: number;
  close: () => void;
  showLibrary: () => void;
  showBoard: () => void;
  exportTool: ReactNode;
}) {
  const boardOpen = mode === 'board' || mode === 'overview';
  return (
    <div className="desk-tools">
      <button
        type="button"
        title="内容库"
        aria-label={`内容库，${cardCount} 项`}
        aria-expanded={mode === 'library'}
        onClick={() => (mode === 'library' ? close() : showLibrary())}
      >
        <LayoutGrid />
        <span>内容库</span>
        {!!cardCount && <b>{cardCount}</b>}
      </button>
      <button
        type="button"
        className="board-trigger"
        title={`${boardOpen ? '收起对照板' : '打开对照板'} · 已固定 ${pinCount} 项`}
        aria-label={`对照板，已固定 ${pinCount} 项`}
        aria-expanded={boardOpen}
        onClick={() => (boardOpen ? close() : showBoard())}
      >
        <Layers aria-hidden="true" />
        <span>对照板</span>
        {!!pinCount && (
          <motion.b key={pinCount} initial={{ scale: 0.75 }} animate={{ scale: 1 }}>
            {pinCount}
          </motion.b>
        )}
      </button>
      {exportTool}
    </div>
  );
}

function useCardFilter(cards: DeskState['cards']) {
  const [grid, setGrid] = useRemembered('grid', true);
  const [query, setQuery] = useRemembered('query', '');
  const [kind, setKind] = useRemembered<Kind | ''>('kind', '');
  const term = query.trim().toLowerCase();
  const filtered = cards.filter((card) => (!kind || card.kind === kind) && card.search.includes(term));
  const types = [...new Set(cards.map((card) => card.kind))];
  return { query, setQuery, kind, setKind, grid, setGrid, types, filtered, term };
}
function LibraryCards({
  filter,
  cardCount,
  pinCount,
  locate,
  showBoard,
}: {
  filter: ReturnType<typeof useCardFilter>;
  cardCount: number;
  pinCount: number;
  locate: (card: Card) => void;
  showBoard: () => void;
}) {
  const { query, setQuery, kind, setKind, grid, setGrid, types, filtered, term } = filter;
  const scroll = useRememberedScroll('libraryTop');
  return (
    <>
      <div className="desk-filter">
        <label>
          <Search />
          <input
            type="search"
            placeholder="搜索内容或提问"
            aria-label="搜索内容或提问"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select aria-label="筛选类型" value={kind} onChange={(e) => setKind(e.target.value as Kind | '')}>
          <option value="">全部类型</option>
          {types.map((k) => (
            <option key={k} value={k}>
              {kinds[k][0]}
            </option>
          ))}
        </select>
        <Action
          label={grid ? '列表视图' : '缩略图视图'}
          icon={grid ? List : LayoutGrid}
          onClick={() => setGrid(!grid)}
        />
      </div>
      {filtered.length ? (
        <div {...scroll} className={`library-entries ${grid ? 'tiles' : 'rows'}`} key={`${kind}:${term}`}>
          {filtered.map((card) => (
            <Thumbnail key={card.id} card={card} locate={() => locate(card)} />
          ))}
        </div>
      ) : (
        <div className="desk-empty">
          <LayoutGrid />
          {cardCount ? '没有匹配的内容' : '此对话暂无可查看的内容'}
          {!!cardCount && (
            <button
              onClick={() => {
                setQuery('');
                setKind('');
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      )}
      {!!pinCount && (
        <button className="open-floats" onClick={() => showBoard()}>
          <Layers />
          查看对照 · {pinCount}
        </button>
      )}
    </>
  );
}
function BoardOverview({
  pinned,
  move,
  showLibrary,
  columns,
  setColumns,
  locate,
  setPreview,
}: Pick<DeskState, 'pinned' | 'move'> & {
  showLibrary: () => void;
  columns: number;
  setColumns: (n: number) => void;
  locate: (card: Card) => void;
  setPreview: (id: string) => void;
}) {
  return (
    <>
      <div className="board-options">
        <button onClick={showLibrary}>
          <Plus />
          从内容库添加
        </button>
        {pinned.length > 1 && (
          <div className="layout-options">
            <Action label="双列对照" icon={Columns2} pressed={columns === 2} onClick={() => setColumns(2)} />
            {pinned.length > 2 && (
              <Action label="三列对照" icon={Columns3} pressed={columns === 3} onClick={() => setColumns(3)} />
            )}
          </div>
        )}
      </div>
      <div {...useRememberedScroll('boardTop')} className="board-grid" data-columns={Math.min(columns, pinned.length)}>
        <AnimatePresence initial={false}>
          {pinned.map((card, i) => (
            <motion.section
              key={card.id}
              className="desk-card"
              layout="position"
              initial={{ opacity: 0, scale: 0.97, y: 9 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97 }}
              transition={{ duration: 0.21 }}
            >
              <div className="card-top">
                <Caption card={card} />
                {pinned.length > 1 && (
                  <>
                    <Action icon={ArrowLeft} label="前移" disabled={!i} onClick={() => move(i, -1)} />
                    <Action
                      icon={ArrowRight}
                      label="后移"
                      disabled={i === pinned.length - 1}
                      onClick={() => move(i, 1)}
                    />
                  </>
                )}
                <Action icon={Crosshair} label="定位原文" onClick={() => locate(card)} />
                <Action icon={Expand} label="放大查看" onClick={() => setPreview(card.id)} />
                <PinButton id={card.id} />
              </div>
              <CardBody card={card} />
            </motion.section>
          ))}
        </AnimatePresence>
      </div>
    </>
  );
}

function useDeskMode(central: boolean, { pins, pinned, toggle: togglePin }: DeskState) {
  const [mode, setMode] = useRemembered<Mode | null>('mode', null);
  const [wide, setWide] = useRemembered('wide', false);
  const [preview, setPreview] = useState<string>();
  const [hosts, setHosts] = useState<{ tools: HTMLElement; panel: HTMLElement }>();
  const reduced = useReducedMotion();
  const panel = useRef<HTMLElement>(null);
  const pendingJump = useRef<HTMLElement | null>(null);
  const [returnToBoard, resumeBoard] = useRemembered('returnToBoard', false);
  const board = mode === 'board';
  const overview = mode === 'overview';
  const shelf = mode === 'library' || overview;
  const full = wide || overview;
  useLayoutEffect(() => {
    if (!central) {
      setHosts(undefined);
      setMode(null);
      setPreview(undefined);
      return;
    }
    setHosts({ tools: document.getElementById('desk-tools')!, panel: document.getElementById('desk-slot')! });
  }, [central]);
  const hadPins = useRef(false);
  useLayoutEffect(() => {
    if (hadPins.current && !pins.length) {
      resumeBoard(false);
      if (board || overview) {
        setMode(null);
        if (!document.querySelector('dialog[open]')) {
          hosts?.tools.querySelector<HTMLElement>('.board-trigger')?.focus({ preventScroll: true });
        }
      }
    }
    hadPins.current = pins.length > 0;
  }, [pins.length, board, overview, hosts]);

  function toggle(id: string) {
    const added = togglePin(id);
    if (!added || !central) return;
    setPreview(undefined);
    if (mode === 'library') resumeBoard(true);
    else if (!overview) setMode('board');
  }
  function showLibrary() {
    resumeBoard(board || overview);
    setWide(false);
    setMode('library');
  }
  function close() {
    const resume = mode === 'library' && returnToBoard && pinned.length > 0;
    if (!pendingJump.current && !document.querySelector('dialog[open]')) {
      hosts?.tools
        .querySelector<HTMLElement>(resume ? '.board-trigger' : '[aria-expanded=true]')
        ?.focus({ preventScroll: true });
    }
    setMode(resume ? 'board' : null);
    setWide(false);
  }
  function locate(card: Card) {
    pendingJump.current = card.node;
    setPreview(undefined);
    setMode(null);
    setWide(false);
    requestAnimationFrame(finishJump);
  }
  function finishJump() {
    const node = pendingJump.current;
    if (!node?.isConnected || panel.current || document.querySelector('dialog.card-preview[open]')) return;
    pendingJump.current = null;
    if (!node.getClientRects().length)
      node.closest('.photo-grid')?.querySelector<HTMLButtonElement>('.more-photos')?.click();
    requestAnimationFrame(() => {
      if (node.isConnected) focusCard(node, !!reduced);
    });
  }
  useLayoutEffect(() => {
    if (!shelf || !hosts) return;
    const workspace = hosts.panel.closest<HTMLElement>('.workspace')!;
    workspace.toggleAttribute('data-shelf', !full);
    const covered = document.querySelectorAll<HTMLElement>(
      '.workspace > .canvas[data-active], .workspace > .message-index'
    );
    function syncFocus() {
      const overlay = full || narrow.matches;
      covered.forEach((node) => {
        node.inert = overlay;
      });
      if (overlay && !document.querySelector('dialog[open]') && !panel.current?.contains(document.activeElement)) {
        panel.current?.querySelector<HTMLElement>('.desk-tabs [aria-pressed=true]')?.focus({ preventScroll: true });
      }
    }
    syncFocus();
    narrow.addEventListener('change', syncFocus);
    return () => {
      workspace.removeAttribute('data-shelf');
      narrow.removeEventListener('change', syncFocus);
      covered.forEach((node) => {
        node.inert = false;
      });
    };
  }, [shelf, full, hosts]);
  useEffect(() => {
    if (!mode) return;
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
  }, [mode, hosts, pinned.length, returnToBoard]);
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

function DeskHeader({
  overview,
  wide,
  cardCount,
  pinCount,
  showLibrary,
  showBoard,
  setWide,
  close,
}: {
  overview: boolean;
  wide: boolean;
  cardCount: number;
  pinCount: number;
  showLibrary: () => void;
  showBoard: () => void;
  setWide: (value: boolean) => void;
  close: () => void;
}) {
  return (
    <div className="desk-top">
      <div className="desk-tabs">
        <button aria-pressed={!overview} onClick={() => overview && showLibrary()}>
          {!overview && <i />}内容库 <b>{cardCount}</b>
        </button>
        <button aria-pressed={overview} onClick={() => showBoard()}>
          {overview && <i />}对照板 <b>{pinCount}</b>
        </button>
      </div>
      {overview ? (
        <Action label="返回浮窗" icon={PanelsTopLeft} onClick={() => showBoard()} />
      ) : (
        <div className="desk-sizing">
          <Action
            label={wide ? '返回分栏' : '展开工作区'}
            icon={wide ? Minimize2 : Maximize2}
            onClick={() => setWide(!wide)}
          />
        </div>
      )}
      <Action label="关闭面板" icon={X} onClick={close} />
    </div>
  );
}

export function ContentDesk({
  session,
  central,
  main,
  aliases,
  children,
  exportTool,
}: {
  central: boolean;
  main: HTMLElement | null;
  session: string;
  aliases: Map<string, string>;
  children: ReactNode;
  exportTool: ReactNode;
}) {
  const desk = useCards(session, aliases, main);
  const { cards, byId, pins, pinned, notice, register, move } = desk;
  const {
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
  } = useDeskMode(central, desk);
  const [columns, setColumns] = useRemembered('columns', 2);
  const filter = useCardFilter(cards);
  const selected = preview && byId.get(preview);
  return (
    <Controls.Provider value={{ pins, toggle, preview: setPreview }}>
      <RegisterContext.Provider value={register}>{children}</RegisterContext.Provider>
      {!central &&
        selected &&
        createPortal(
          <Preview card={selected} close={() => setPreview(undefined)} locate={() => locate(selected)} />,
          document.body
        )}
      {central &&
        hosts &&
        createPortal(
          <DeskTools
            mode={mode}
            cardCount={cards.length}
            pinCount={pinned.length}
            close={close}
            showLibrary={showLibrary}
            showBoard={() => setMode('board')}
            exportTool={exportTool}
          />,
          hosts.tools
        )}
      {central &&
        hosts &&
        createPortal(
          <>
            <AnimatePresence onExitComplete={() => requestAnimationFrame(finishJump)}>
              {board && (
                <FloatingBoard
                  key="board"
                  session={session}
                  pinned={pinned}
                  locate={locate}
                  library={showLibrary}
                  overview={() => setMode('overview')}
                  close={close}
                  body={(card) => <CardBody card={card} />}
                />
              )}
              {shelf && (
                <motion.aside
                  key="desk"
                  ref={panel}
                  className={`desk${full ? ' wide' : ''}`}
                  aria-label={overview ? '对照总览' : '内容库'}
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: 16 }}
                  transition={{ duration: reduced ? 0 : 0.22, ease: [0.2, 0.8, 0.2, 1] }}
                >
                  <DeskHeader
                    overview={overview}
                    wide={wide}
                    cardCount={cards.length}
                    pinCount={pinned.length}
                    showLibrary={showLibrary}
                    showBoard={() => setMode('board')}
                    setWide={setWide}
                    close={close}
                  />
                  {notice && (
                    <p className="desk-notice" role="alert">
                      {notice}
                    </p>
                  )}
                  <div className="desk-page">
                    {overview ? (
                      <BoardOverview
                        pinned={pinned}
                        move={move}
                        showLibrary={showLibrary}
                        columns={columns}
                        setColumns={setColumns}
                        locate={locate}
                        setPreview={setPreview}
                      />
                    ) : (
                      <LibraryCards
                        filter={filter}
                        cardCount={cards.length}
                        pinCount={pinned.length}
                        locate={locate}
                        showBoard={() => setMode('board')}
                      />
                    )}
                  </div>
                </motion.aside>
              )}
            </AnimatePresence>
            {!shelf && notice && (
              <div role="alert" className="desk-warning">
                {notice}
              </div>
            )}
            <AnimatePresence onExitComplete={() => requestAnimationFrame(finishJump)}>
              {selected && (
                <Preview card={selected} close={() => setPreview(undefined)} locate={() => locate(selected)} />
              )}
            </AnimatePresence>
          </>,
          hosts.panel
        )}
    </Controls.Provider>
  );
}
