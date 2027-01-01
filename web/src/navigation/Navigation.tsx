import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CirclePause,
  GitFork,
  List,
  LoaderCircle,
  Maximize2,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings2,
  SquarePen,
  X,
} from 'lucide-react';
import { useDialog } from '../ui/useDialog.ts';
import { Mark, Wordmark } from '../ui/Mark.tsx';
import type { useHistory } from './useHistory.ts';

interface NavigationProps {
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  feed: ReturnType<typeof useHistory>;
  parents: Map<string, string>;
  extras: ReactNode;
  id?: string;
  disabled: boolean;
  questions: string[];
  current: number;
  open: (id?: string, promote?: boolean) => void;
  counts: Map<string, number>;
  unread: Set<string>;
  jump: (index: number) => void;
  settings: () => void;
}

type DrawerName = 'history' | 'messages';
function Drawer({ name, children, close }: { name: DrawerName; children: ReactNode; close: () => void }) {
  const ref = useDialog();
  return (
    <motion.dialog
      ref={ref}
      aria-label={name === 'history' ? '对话列表' : '我的消息'}
      className="drawer"
      id={`${name}-nav`}
      initial={{ x: '-100%' }}
      animate={{ x: 0 }}
      exit={{ x: '-100%' }}
      transition={{ duration: 0.23, ease: [0.2, 0.75, 0.25, 1] }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <button className="icon close" aria-label="关闭侧栏" onClick={close}>
        <X />
      </button>
      {children}
    </motion.dialog>
  );
}

export function MessageIndex({
  questions,
  current,
  jump,
  label = '我的消息',
}: Pick<NavigationProps, 'questions' | 'current' | 'jump'> & { label?: string }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.children[current];
    if (!box || !row) return;
    function reveal() {
      if (!box || !row) return;
      const bounds = box.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      if (rect.top < bounds.top) box.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom) box.scrollTop += rect.bottom - bounds.bottom;
    }
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    return () => observer.disconnect();
  }, [current, questions.length]);
  return (
    <nav className="message-index" aria-label={label}>
      <div className="message-list" ref={list}>
        {questions.map((text, i) => (
          <button
            key={i}
            className="message-link"
            aria-current={current === i ? 'location' : undefined}
            title={text}
            aria-label={`第 ${i + 1} 条消息：${text}`}
            onClick={() => jump(i)}
          >
            <span className="turn-number">{String(i + 1).padStart(2, '0')}</span>
            <span className="turn-text">{text}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}

const narrow = matchMedia('(max-width: 900px)');

type HistoryItems = NonNullable<NavigationProps['feed']['items']>;
function historyTree(
  eligible: HistoryItems | undefined,
  parents: NavigationProps['parents'],
  expandedTrees: Set<string>,
  term: string,
  id?: string
) {
  const ids = new Set(eligible?.map((item) => item.id));
  const children = new Map<string, NonNullable<typeof eligible>>();
  for (const item of eligible ?? []) {
    const parent = parents.get(item.id);
    if (parent && ids.has(parent)) {
      const group = children.get(parent) ?? [];
      group.push(item);
      children.set(parent, group);
    }
  }
  const reveal = new Set(expandedTrees);
  for (const item of eligible ?? []) {
    if (item.id !== id && item.status === 'idle') continue;
    let parent = parents.get(item.id);
    while (parent && !reveal.has(parent)) {
      reveal.add(parent);
      parent = parents.get(parent);
    }
  }
  const depth = new Map<string, number>();
  const results: NonNullable<typeof eligible> = [];
  function append(item: NonNullable<typeof eligible>[number], level: number) {
    results.push(item);
    depth.set(item.id, level);
    if (!term && reveal.has(item.id)) for (const child of children.get(item.id) ?? []) append(child, level + 1);
  }
  for (const item of eligible ?? []) {
    if (term ? (item.title || '未命名对话').toLowerCase().includes(term) : !ids.has(parents.get(item.id) ?? ''))
      append(item, 0);
  }
  return { results, depth, reveal, children };
}

function HistoryRow({
  item,
  id,
  count,
  unread,
  select,
  disabled,
  archive,
  archiveSwitch,
  inArchive,
  canExpand,
  expanded,
  depth,
  toggle,
}: Pick<NavigationProps, 'id' | 'disabled'> & {
  item: HistoryItems[number];
  count?: number;
  unread: boolean;
  select: NavigationProps['open'];
  archive: NavigationProps['feed']['archive']['archive'];
  archiveSwitch: React.RefObject<HTMLButtonElement | null>;
  inArchive: boolean;
  canExpand: boolean;
  expanded: boolean;
  depth: number;
  toggle: () => void;
}) {
  const action = inArchive ? '恢复到对话列表' : '归档';
  const title = item.title || '未命名对话';
  const status = item.status === 'waiting' ? '待确认' : item.status === 'running' ? '进行中' : '';
  const name = [item.forked && '分支', title, status, unread && '新回复', count && count > 1 && `${count} 个窗口`]
    .filter(Boolean)
    .join(' · ');
  return (
    <motion.div className="rail-row" layout="position" transition={{ duration: 0.2 }}>
      {canExpand && (
        <button className="tree-toggle" aria-label="展开或收起分支" aria-expanded={expanded} onClick={toggle}>
          {expanded ? '−' : '+'}
        </button>
      )}
      <button
        style={{
          paddingLeft: 10 + Math.min(4, depth) * 10 + (canExpand ? 20 : 0),
        }}
        className="rail-item"
        draggable={!disabled}
        onDragStart={(e) => e.dataTransfer.setData('application/x-moji-branch', item.id)}
        data-unread={unread || undefined}
        disabled={disabled}
        title={name}
        aria-label={name}
        aria-current={item.id === id ? 'page' : undefined}
        onClick={() => select(item.id)}
      >
        {item.status === 'running' ? (
          <LoaderCircle className="chat-running" />
        ) : item.status === 'waiting' ? (
          <CirclePause className="chat-waiting" />
        ) : item.forked ? (
          <GitFork />
        ) : (
          <MessageCircle />
        )}
        {count !== undefined && count > 1 && <small className="scene-count">▦ {count}</small>}
        <span>{title}</span>
      </button>
      <div className="rail-actions">
        {item.id !== id && (
          <button
            title="设为主对话"
            aria-label={`设为主对话：${title}`}
            disabled={disabled}
            onClick={() => select(item.id, true)}
          >
            <Maximize2 />
          </button>
        )}
        {item.status === 'idle' && (
          <button
            title={action}
            aria-label={`${action}：${title}`}
            disabled={disabled}
            onClick={(e) => {
              if (!archive(item, !inArchive)) return;
              if (e.detail === 0) {
                const row = e.currentTarget.closest('.rail-row')!;
                const neighbor = row.nextElementSibling ?? row.previousElementSibling;
                const target = neighbor?.querySelector<HTMLButtonElement>('.rail-item') ?? archiveSwitch.current;
                target?.focus({ preventScroll: true });
              }
            }}
          >
            {inArchive ? <ArchiveRestore /> : <Archive />}
          </button>
        )}
      </div>
    </motion.div>
  );
}

function useHistoryFilter(feed: NavigationProps['feed'], parents: NavigationProps['parents'], id?: string) {
  const [query, setQuery] = useState('');
  const [inArchive, setInArchive] = useState(false);
  const {
    items,
    archive: { isArchived },
  } = feed;
  const history = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();
  const archivedCount = items?.filter(isArchived).length ?? 0;
  const active = items?.find((item) => item.id === id);
  useEffect(() => {
    if (active?.runId) setInArchive(false);
  }, [active?.runId]);
  const [expandedTrees, setExpandedTrees] = useState(new Set<string>());
  const eligible = items?.filter((item) => isArchived(item) === inArchive);
  const { results, children, depth, reveal } = historyTree(eligible, parents, expandedTrees, term, id);
  function toggleTree(id: string) {
    setExpandedTrees((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
  useLayoutEffect(() => {
    if (history.current && results?.[0]?.id === id) history.current.scrollTop = 0;
  }, [results?.[0]?.id, id]);
  useLayoutEffect(() => {
    if (history.current) history.current.scrollTop = 0;
  }, [inArchive, term]);
  return {
    history,
    query,
    setQuery,
    inArchive,
    setInArchive,
    term,
    archivedCount,
    results,
    children,
    depth,
    reveal,
    toggleTree,
  };
}

function HistoryEmpty({ loading, filtered, inArchive }: { loading: boolean; filtered: boolean; inArchive: boolean }) {
  return (
    <p className="rail-empty" role="status">
      {loading ? '正在加载…' : filtered ? '没有匹配的对话' : inArchive ? '暂无已归档对话' : '还没有对话'}
    </p>
  );
}

export function Navigation({
  feed,
  parents,
  counts,
  unread,
  extras,
  id,
  disabled,
  questions,
  current,
  open,
  jump,
  settings,
  expanded,
  setExpanded,
}: NavigationProps) {
  const [mobile, setMobile] = useState(narrow.matches);
  const [drawer, setDrawer] = useState<DrawerName>();
  const { items, error, reload } = feed;
  const { archive, archiveError } = feed.archive;
  const archiveSwitch = useRef<HTMLButtonElement>(null);
  const visible = mobile ? drawer === 'history' : expanded;
  const {
    history,
    query,
    setQuery,
    inArchive,
    setInArchive,
    term,
    archivedCount,
    results,
    children,
    depth,
    reveal,
    toggleTree,
  } = useHistoryFilter(feed, parents, id);
  useEffect(() => {
    function resize() {
      setMobile(narrow.matches);
      setDrawer(undefined);
    }
    narrow.addEventListener('change', resize);
    return () => narrow.removeEventListener('change', resize);
  }, []);
  function select(next?: string, promote = false) {
    setDrawer(undefined);
    setQuery('');
    if (!next) setInArchive(false);
    open(next, promote);
  }
  const label = visible ? '收起侧栏' : '打开侧栏';
  const searchLabel = inArchive ? '搜索已归档对话' : '搜索对话';
  const messageIndex = questions.length > 0 && (
    <MessageIndex
      key={id}
      questions={questions}
      current={current}
      jump={(i) => {
        setDrawer(undefined);
        jump(i);
      }}
    />
  );
  const sidebar = (
    <aside className="rail" aria-label={inArchive ? '已归档对话' : '对话列表'}>
      <button className="new-chat" disabled={disabled} onClick={() => select()}>
        <Plus />
        新对话
      </button>
      <div className="rail-extras" onClick={() => setDrawer(undefined)}>
        {extras}
      </div>
      <label className="rail-search">
        <Search />
        <input
          type="search"
          placeholder={searchLabel}
          aria-label={searchLabel}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <section className="conversations">
        {error && (
          <p role="alert">
            {error} <button onClick={reload}>重试</button>
          </p>
        )}
        {archiveError && <p role="alert">{archiveError}</p>}
        <motion.div layoutScroll className="rail-list" ref={history}>
          {results.map((item) => (
            <HistoryRow
              key={item.id}
              item={item}
              count={counts.get(item.id)}
              unread={unread.has(item.id)}
              id={id}
              select={select}
              disabled={disabled}
              archive={archive}
              archiveSwitch={archiveSwitch}
              inArchive={inArchive}
              canExpand={!term && children.has(item.id)}
              expanded={reveal.has(item.id)}
              depth={depth.get(item.id) ?? 0}
              toggle={() => toggleTree(item.id)}
            />
          ))}
          {!error && !results?.length && <HistoryEmpty loading={!items} filtered={!!term} inArchive={inArchive} />}
        </motion.div>
      </section>
      <button
        className="rail-switch"
        ref={archiveSwitch}
        onClick={() => {
          setInArchive(!inArchive);
          setQuery('');
        }}
      >
        {inArchive ? (
          <>
            <ArrowLeft />
            返回对话列表
          </>
        ) : (
          <>
            <Archive />
            已归档{!!archivedCount && <span>{archivedCount}</span>}
          </>
        )}
      </button>
    </aside>
  );
  return (
    <>
      <header>
        <div className="brand-group">
          <button className="brand" aria-label="墨叽 · 新对话" disabled={disabled} onClick={() => select()}>
            <Mark />
            <Wordmark />
          </button>
          <button
            className="icon"
            aria-label={label}
            title={label}
            aria-expanded={visible}
            aria-controls="history-nav"
            onClick={() => (mobile ? setDrawer('history') : setExpanded(!expanded))}
          >
            {visible ? <PanelLeftClose /> : <PanelLeftOpen />}
          </button>
        </div>
        <nav aria-label="对话操作">
          <div id="desk-tools" />
          {mobile && messageIndex && (
            <button
              className="icon"
              title="我的消息"
              aria-label="我的消息"
              aria-controls="messages-nav"
              aria-expanded={drawer === 'messages'}
              onClick={() => setDrawer('messages')}
            >
              <List />
            </button>
          )}
          {!visible && (
            <button className="icon" title="新对话" aria-label="新对话" onClick={() => select()} disabled={disabled}>
              <SquarePen />
            </button>
          )}
          <button className="icon" title="设置" aria-label="设置" onClick={settings} disabled={disabled}>
            <Settings2 />
          </button>
        </nav>
      </header>
      <div id="desk-slot" />
      {mobile ? (
        <AnimatePresence>
          {drawer && (
            <Drawer name={drawer} close={() => setDrawer(undefined)}>
              {drawer === 'history' ? (
                sidebar
              ) : (
                <>
                  <h2>我的消息</h2>
                  {messageIndex}
                </>
              )}
            </Drawer>
          )}
        </AnimatePresence>
      ) : (
        <>
          <div className="rail-frame" id="history-nav" inert={!expanded}>
            {sidebar}
          </div>
          {messageIndex}
        </>
      )}
    </>
  );
}
