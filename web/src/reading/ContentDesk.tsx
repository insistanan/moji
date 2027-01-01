import { useContext, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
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
import type { Conversation } from '@shared/chat/messages.ts';
import { useDialog } from '../ui/useDialog.ts';
import { Action, Controls, PinButton, kinds, type Card, type Kind } from './Clip.tsx';
import { CardBody, ExportSlot } from './CardSource.tsx';
import { FloatingBoard } from './FloatingBoard.tsx';
import { CardRegistry, useCards } from './useCards.ts';
import { useDeskMode, type Mode } from './useDeskMode.ts';
import { useRemembered, useRememberedScroll } from '../workbench/windowMemory.tsx';

type DeskState = ReturnType<typeof useCards>;
type Locate = (card: Card) => void;

function Caption({ card }: { card: Card }) {
  const [label, Icon] = kinds[card.kind];
  return (
    <div className="card-caption">
      <small>
        <Icon />
        {label}
        <i />第 {card.turn} 轮
        <i />
        <span title={card.origin}>{card.origin}</span>
      </small>
      <strong title={card.name}>{card.name}</strong>
    </div>
  );
}

function Thumbnail({ card, locate }: { card: Card; locate: Locate }) {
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
        <Action icon={Crosshair} label="定位原文" onClick={() => locate(card)} />
        <PinButton id={card.id} />
      </div>
    </motion.div>
  );
}

function Preview({ card, close, locate }: { card: Card; close: () => void; locate: Locate }) {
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
          <Action icon={Crosshair} label="定位原文" onClick={() => locate(card)} />
          <PinButton id={card.id} />
          <Action icon={X} label="关闭预览" onClick={close} />
        </div>
        <CardBody card={card} />
      </section>
    </motion.dialog>
  );
}

type Navigation = {
  cardCount: number;
  pinCount: number;
  close: () => void;
  showLibrary: () => void;
  showBoard: () => void;
};

function DeskTools({
  mode,
  cardCount,
  pinCount,
  close,
  showLibrary,
  showBoard,
  exportSlot,
}: Navigation & {
  mode: Mode | null;
  exportSlot: (node: HTMLSpanElement | null) => void;
}) {
  const boardOpen = mode === 'board' || mode === 'overview';
  return (
    <div className="desk-tools">
      <button
        type="button"
        title="内容库"
        aria-label={`内容库，${cardCount} 项`}
        aria-expanded={mode === 'library'}
        onClick={mode === 'library' ? close : showLibrary}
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
        onClick={boardOpen ? close : showBoard}
      >
        <Layers aria-hidden="true" />
        <span>对照板</span>
        {!!pinCount && (
          <motion.b key={pinCount} initial={{ scale: 0.75 }} animate={{ scale: 1 }}>
            {pinCount}
          </motion.b>
        )}
      </button>
      <span className="desk-export" ref={exportSlot} />
    </div>
  );
}

function LibraryCards({
  cards,
  primary,
  pinCount,
  locate,
  showBoard,
}: {
  cards: Card[];
  primary?: string;
  pinCount: number;
  locate: Locate;
  showBoard: () => void;
}) {
  const [grid, setGrid] = useRemembered('grid', true);
  const [query, setQuery] = useRemembered('query', '');
  const [kind, setKind] = useRemembered<Kind | ''>('kind', '');
  const [scope, setScope] = useRemembered('source', '');
  const scroll = useRememberedScroll('libraryTop');
  const origins = new Map(cards.map((card) => [card.session, card.origin]));
  const types = new Set(cards.map((card) => card.kind));
  const term = query.trim().toLowerCase();
  const session = scope === 'primary' ? primary : scope;
  const filtered = cards.filter(
    (card) =>
      (!scope || card.session === session) &&
      (!kind || card.kind === kind) &&
      (card.search.includes(term) || card.origin.toLowerCase().includes(term))
  );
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
          {kind && !types.has(kind) && <option value={kind}>{kinds[kind][0]}</option>}
          {[...types].map((k) => (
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
        {(origins.size > 1 || scope || (origins.size === 1 && !origins.has(primary ?? ''))) && (
          <select
            className="desk-origin"
            aria-label="筛选来源对话"
            value={scope}
            onChange={(e) => setScope(e.target.value)}
          >
            <option value="">全部对话</option>
            <option value="primary">当前主对话</option>
            {scope && scope !== 'primary' && !origins.has(scope) && <option value={scope}>来源对话暂无内容</option>}
            {[...origins].map(([id, title]) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
        )}
      </div>
      {filtered.length ? (
        <div {...scroll} className={`library-entries ${grid ? 'tiles' : 'rows'}`} key={`${session}:${kind}:${term}`}>
          {filtered.map((card) => (
            <Thumbnail key={card.id} card={card} locate={locate} />
          ))}
        </div>
      ) : (
        <div className="desk-empty">
          <LayoutGrid />
          {cards.length ? '没有匹配的内容' : '当前现场暂无可查看的内容'}
          {!!(scope || kind || term) && (
            <button
              onClick={() => {
                setQuery('');
                setKind('');
                setScope('');
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      )}
      {!!pinCount && (
        <button className="open-floats" onClick={showBoard}>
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
  locate,
}: Pick<DeskState, 'pinned' | 'move'> & {
  showLibrary: () => void;
  locate: Locate;
}) {
  const [columns, setColumns] = useRemembered('columns', 2);
  const { preview } = useContext(Controls)!;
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
                <Action icon={Expand} label="放大查看" onClick={() => preview(card.id)} />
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

function DeskHeader({
  overview,
  wide,
  cardCount,
  pinCount,
  showLibrary,
  showBoard,
  setWide,
  close,
}: Navigation & {
  overview: boolean;
  wide: boolean;
  setWide: (value: boolean) => void;
}) {
  return (
    <div className="desk-top">
      <div className="desk-tabs">
        <button aria-pressed={!overview} onClick={() => overview && showLibrary()}>
          {!overview && <i />}内容库 <b>{cardCount}</b>
        </button>
        <button aria-pressed={overview} onClick={showBoard}>
          {overview && <i />}对照板 <b>{pinCount}</b>
        </button>
      </div>
      {overview ? (
        <Action label="返回浮窗" icon={PanelsTopLeft} onClick={showBoard} />
      ) : (
        <div className="desk-sizing">
          <Action
            label={wide ? '返回侧边抽屉' : '展开工作区'}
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
  active,
  primary,
  items,
  reveal,
  children,
}: {
  active: boolean;
  primary?: string;
  items: Conversation[];
  reveal: (session: string) => void;
  children: ReactNode;
}) {
  const titles = useMemo(() => new Map(items.map((item) => [item.id, item.title])), [items]);
  const desk = useCards(titles);
  const { cards, byId, pins, pinned, notice, publish, move } = desk;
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
  } = useDeskMode(active, desk, reveal);
  const [exportSlot, setExportSlot] = useState<HTMLSpanElement | null>(null);
  const selected = preview && byId.get(preview);
  const showBoard = () => setMode('board');
  const navigation = { cardCount: cards.length, pinCount: pins.length, close, showLibrary, showBoard };
  const visible = primary || desk.sources.size || pins.length;
  return (
    <Controls.Provider value={{ pins, toggle, preview: setPreview }}>
      <CardRegistry.Provider value={publish}>
        <ExportSlot.Provider value={exportSlot}>{children}</ExportSlot.Provider>
      </CardRegistry.Provider>
      {hosts &&
        !!visible &&
        createPortal(<DeskTools {...navigation} mode={mode} exportSlot={setExportSlot} />, hosts.tools)}
      {hosts &&
        createPortal(
          <>
            <AnimatePresence onExitComplete={() => requestAnimationFrame(finishJump)}>
              {board && (
                <FloatingBoard
                  key="board"
                  pinned={pinned}
                  locate={locate}
                  library={showLibrary}
                  overview={() => setMode('overview')}
                  close={close}
                  primary={primary}
                />
              )}
              {shelf && (
                <motion.aside
                  key="desk"
                  ref={panel}
                  className={`desk${full ? ' wide' : ''}`}
                  aria-label={overview ? '对照总览' : '内容库'}
                  initial={{ x: reduced || full ? '0%' : '100%', opacity: 0 }}
                  animate={{ x: '0%', opacity: 1 }}
                  exit={{ x: reduced || full ? '0%' : '100%', opacity: 0, transition: { duration: reduced ? 0 : 0.17 } }}
                  transition={{ duration: reduced ? 0 : 0.24, ease: [0.32, 0.72, 0, 1] }}
                >
                  <DeskHeader {...navigation} overview={overview} wide={wide} setWide={setWide} />
                  {notice && (
                    <p className="desk-notice" role="alert">
                      {notice}
                    </p>
                  )}
                  <div className="desk-page">
                    {overview ? (
                      <BoardOverview pinned={pinned} move={move} showLibrary={showLibrary} locate={locate} />
                    ) : (
                      <LibraryCards
                        cards={cards}
                        primary={primary}
                        pinCount={pins.length}
                        locate={locate}
                        showBoard={showBoard}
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
                <Preview key={selected.id} card={selected} close={() => setPreview(undefined)} locate={locate} />
              )}
            </AnimatePresence>
          </>,
          hosts.panel
        )}
    </Controls.Provider>
  );
}
