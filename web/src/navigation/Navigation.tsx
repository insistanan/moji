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
import { useHistory } from './useHistory.ts';
import { useArchive } from './useArchive.ts';

interface NavigationProps {
  id?: string;
  disabled: boolean;
  questions: string[];
  current: number;
  open: (id?: string) => void;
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

function MessageIndex({ questions, current, jump }: Pick<NavigationProps, 'questions' | 'current' | 'jump'>) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.children[current];
    if (!box || !row) return;
    const bounds = box.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top) box.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) box.scrollTop += rect.bottom - bounds.bottom;
  }, [current, questions.length]);
  return (
    <nav className="message-index" aria-label="我的消息">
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

export function Navigation({ id, disabled, questions, current, open, jump, settings }: NavigationProps) {
  const [mobile, setMobile] = useState(narrow.matches);
  const [expanded, setExpanded] = useState(true);
  const [drawer, setDrawer] = useState<DrawerName>();
  const [query, setQuery] = useState('');
  const [inArchive, setInArchive] = useState(false);
  const { items, error, reload } = useHistory();
  const { archive, isArchived, archiveError } = useArchive();
  const history = useRef<HTMLDivElement>(null);
  const archiveSwitch = useRef<HTMLButtonElement>(null);
  const visible = mobile ? drawer === 'history' : expanded;
  const term = query.trim().toLowerCase();
  const archivedCount = items?.filter(isArchived).length ?? 0;
  const active = items?.find((item) => item.id === id);
  useEffect(() => {
    if (active?.runId) setInArchive(false);
  }, [active?.runId]);
  const results = items?.filter((item) =>
    isArchived(item) === inArchive && (item.title || '未命名对话').toLowerCase().includes(term)
  );
  useEffect(() => {
    function resize() {
      setMobile(narrow.matches);
      setDrawer(undefined);
    }
    narrow.addEventListener('change', resize);
    return () => narrow.removeEventListener('change', resize);
  }, []);
  useLayoutEffect(() => {
    if (history.current && results?.[0]?.id === id) history.current.scrollTop = 0;
  }, [results?.[0]?.id, id]);
  useLayoutEffect(() => {
    if (history.current) history.current.scrollTop = 0;
  }, [inArchive, term]);
  function select(next?: string) {
    setDrawer(undefined);
    setQuery('');
    if (!next) setInArchive(false);
    open(next);
  }
  const label = visible ? '收起侧栏' : '打开侧栏';
  const searchLabel = inArchive ? '搜索已归档对话' : '搜索对话';
  const action = inArchive ? '恢复到对话列表' : '归档';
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
          {results?.map((item) => {
            const title = item.title || '未命名对话';
            const status = item.status === 'waiting' ? '待确认' : item.status === 'running' ? '进行中' : '';
            const name = [item.forked && '分支', title, status].filter(Boolean).join(' · ');
            return (
              <motion.div key={item.id} className="rail-row" layout="position" transition={{ duration: .2 }}>
                <button
                  className="rail-item"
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
                  <span>{title}</span>
                </button>
                {item.status === 'idle' && (
                  <button
                    className="rail-archive"
                    title={action}
                    aria-label={`${action}：${title}`}
                    disabled={disabled}
                    onClick={(e) => {
                      if (!archive(item, !inArchive)) return;
                      if (e.detail === 0) {
                        const row = e.currentTarget.parentElement!;
                        const neighbor = row.nextElementSibling ?? row.previousElementSibling;
                        const target = neighbor?.querySelector<HTMLButtonElement>('.rail-item') ?? archiveSwitch.current;
                        target?.focus({ preventScroll: true });
                      }
                    }}
                  >
                    {inArchive ? <ArchiveRestore /> : <Archive />}
                  </button>
                )}
              </motion.div>
            );
          })}
          {!error && !results?.length && (
            <p className="rail-empty" role="status">
              {!items ? '正在加载…' : term ? '没有匹配的对话' : inArchive ? '暂无已归档对话' : '还没有对话'}
            </p>
          )}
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
        {inArchive ? <><ArrowLeft />返回对话列表</> : <><Archive />已归档{!!archivedCount && <span>{archivedCount}</span>}</>}
      </button>
    </aside>
  );
  return (
    <>
      <header>
        <div className="brand-group">
          <button className="brand" aria-label="墨叽 · 新对话" disabled={disabled} onClick={() => select()}>
            <Mark /><Wordmark />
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
