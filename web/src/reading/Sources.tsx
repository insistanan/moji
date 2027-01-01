import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
import { ArrowLeft, ArrowUpRight, BookmarkPlus, ChevronRight, Globe2, Search, X } from 'lucide-react';
import type { Source } from '@shared/chat/messages.ts';
import { AnswerContext, Clip } from './Clip.tsx';
import { Gallery } from './Pictures.tsx';
import { webUrl } from '@shared/urls.ts';
import { useDialog } from '../ui/useDialog.ts';
import { pageKey, type SearchGroup } from './searchGroups.ts';

type Selection = { first: number; url?: string };
export const Reader = createContext<{
  links: Map<string, number>;
  open: (target: Selection) => void;
} | null>(null);

type SourceCollect = (group: SearchGroup, item: Source) => void;
export function SourceReader({
  collect,
  groups,
  links,
  children,
}: {
  collect?: SourceCollect;
  groups: Map<number, SearchGroup>;
  links: Map<string, number>;
  children: ReactNode;
}) {
  const [selection, open] = useState<Selection>();
  const group = selection && groups.get(selection.first);
  const context = useMemo(() => ({ links, open }), [links]);
  return (
    <Reader.Provider value={context}>
      {children}
      {createPortal(
        <AnimatePresence>
          {group && (
            <Drawer
              collect={collect}
              key={group.first}
              group={group}
              initial={selection?.url}
              close={() => open(undefined)}
            />
          )}
        </AnimatePresence>,
        document.body
      )}
    </Reader.Provider>
  );
}

function standardClick(e: React.MouseEvent) {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
}
export function Citation({ href, children }: { href?: string; children?: ReactNode }) {
  const reader = useContext(Reader);
  const url = href && webUrl(href);
  const first = url ? reader?.links.get(pageKey(url)) : undefined;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => {
        if (reader && first !== undefined && standardClick(e)) {
          e.preventDefault();
          reader.open({ first, url: href });
        }
      }}
    >
      {children}
    </a>
  );
}

function host(url: URL) {
  return url.hostname.replace(/^www\./, '');
}
function Results({
  items,
  choose,
  collect,
}: {
  items: Source[];
  choose: (url: string) => void;
  collect?: (item: Source) => void;
}) {
  if (!items.length) return <p className="result-empty">没有匹配的来源</p>;
  return (
    <div className="result-list">
      {items.map((item) => {
        const url = webUrl(item.url);
        if (!url)
          return (
            <p role="alert" key={item.url}>
              {item.title}：链接无效。
            </p>
          );
        return (
          <div className="result-row" key={item.url}>
            <a
              className="result-main"
              href={url.href}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                if (!standardClick(e)) return;
                e.preventDefault();
                choose(item.url);
              }}
            >
              <small>
                <i>{host(url)[0]}</i>
                {host(url)}
                {item.publishedAt && <time>{item.publishedAt.slice(0, 10)}</time>}
              </small>
              <strong>{item.title}</strong>
              {item.snippet && <span>{item.snippet}</span>}
            </a>
            {collect && (
              <button
                type="button"
                className="result-collect"
                title="收藏"
                aria-label={`收藏：${item.title}`}
                onClick={() => collect(item)}
              >
                <BookmarkPlus aria-hidden="true" />
                收藏
              </button>
            )}
            <a
              className="result-external"
              href={url.href}
              target="_blank"
              rel="noreferrer"
              title="在新标签页打开"
              aria-label={`在新标签页打开：${item.title}`}
            >
              <ArrowUpRight />
            </a>
          </div>
        );
      })}
    </div>
  );
}

function SourceSummary({ group }: { group: SearchGroup }) {
  const { identity } = useContext(AnswerContext);
  const { open } = useContext(Reader)!;
  const { items, rounds, first } = group;
  const sites = [
    ...new Set(
      items.flatMap((item) => {
        const url = webUrl(item.url);
        return url ? [host(url)] : [];
      })
    ),
  ];
  return (
    <>
      <button
        className="source-summary"
        data-source-group={first}
        aria-haspopup="dialog"
        onClick={() => open({ first })}
      >
        <Globe2 />
        <span>{rounds.length} 次搜索</span>
        <i />
        <strong>{items.length} 个来源</strong>
        <span className="site-stack" aria-hidden="true">
          {sites.slice(0, 3).map((site) => (
            <b key={site} title={site}>
              {site[0]}
            </b>
          ))}
        </span>
        <ChevronRight />
      </button>
      {!identity && <Results items={items} choose={(url) => open({ first, url })} />}
    </>
  );
}
export function Sources({ group }: { group: SearchGroup }) {
  const queries = group.rounds.map((round) => round.query);
  const keywords = [
    ...queries,
    ...group.rounds.map((round) => round.note),
    ...group.items.flatMap((item) => [item.title, item.url, item.snippet]),
  ].join(' ');
  return (
    <>
      <Clip kind="sources" media={group} title={queries[0] || group.items[0]?.title || '搜索记录'} keywords={keywords}>
        <SourceSummary group={group} />
      </Clip>
      {!!group.images.length && <Gallery items={group.images} />}
    </>
  );
}

function SourcePage({ page, source }: { page: URL; source?: Source }) {
  const [expanded, setExpanded] = useState(false);
  const title = source?.title || host(page);
  return (
    <div className="source-page">
      <div className="source-article">
        <h2>{title}</h2>
        {source?.snippet && <p>{source.snippet}</p>}
      </div>
      <button
        type="button"
        className="source-preview-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Globe2 />
        {expanded ? '收起原网页' : '预览原网页'}
        <ChevronRight />
      </button>
      {expanded && <SourceFrame title={title} url={page.href} />}
    </div>
  );
}

function SourceFrame({ url, title }: { url: string; title: string }) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'slow' | 'error' | 'ready'>('loading');
  useEffect(() => {
    if (status !== 'loading') return;
    const timer = window.setTimeout(() => setStatus('slow'), 10000);
    return () => window.clearTimeout(timer);
  }, [status]);
  function retry() {
    setStatus('loading');
    setAttempt((value) => value + 1);
  }
  return (
    <div className="source-frame">
      <iframe
        key={attempt}
        title={title}
        src={url}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts"
        inert={status !== 'ready'}
        onLoad={() => setStatus('ready')}
        onError={() => setStatus('error')}
      />
      <AnimatePresence>
        {status !== 'ready' && (
          <motion.div
            className={`source-loader ${status}`}
            initial={false}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
          >
            <span role="status">
              <Globe2 />
              {status === 'loading'
                ? '正在加载原网页…'
                : status === 'slow'
                  ? '原网页加载较慢，可以继续等待。'
                  : '暂时无法加载原网页。'}
            </span>
            {status !== 'loading' && (
              <nav aria-label="原网页加载选项">
                <button type="button" onClick={retry}>
                  重新加载
                </button>
                <a href={url} target="_blank" rel="noreferrer">
                  打开原文 <ArrowUpRight />
                </a>
              </nav>
            )}
            {status === 'loading' && (
              <div className="source-skeleton" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
                <i />
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function sourceResults(group: SearchGroup, selected: string | undefined, filter: string, round: number) {
  const page = selected ? webUrl(selected) : undefined;
  const source =
    page &&
    group.items.find((item) => {
      const url = webUrl(item.url);
      return url && pageKey(url) === pageKey(page);
    });
  const term = filter.toLowerCase().trim();
  const batch = group.rounds[round];
  const matches = group.items.filter(
    (item) =>
      (!batch || batch.urls.includes(item.url)) &&
      [item.title, item.url, item.snippet].join(' ').toLowerCase().includes(term)
  );
  return { page, source, term, batch, matches };
}
function Drawer({
  collect,
  group,
  initial,
  close,
}: {
  collect?: SourceCollect;
  group: SearchGroup;
  initial?: string;
  close: () => void;
}) {
  const dialog = useDialog();
  const present = useIsPresent();
  const [round, setRound] = useState(-1);
  const [filter, setFilter] = useState('');
  const [selected, select] = useState(initial);
  const { page, source, term, batch, matches } = sourceResults(group, selected, filter, round);
  const lastLink = useRef<HTMLElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (selected) back.current?.focus({ preventScroll: true });
    else lastLink.current?.focus({ preventScroll: true });
  }, [selected]);
  return (
    <motion.dialog
      ref={dialog}
      aria-label="搜索来源"
      className={`source-drawer${page ? ' reading-page' : ''}`}
      data-leaving={!present}
      initial={{ opacity: 0, x: 48 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 32 }}
      transition={{ duration: present ? 0.29 : 0.18, ease: [0.2, 0.8, 0.2, 1] }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (page && !initial) select(undefined);
        else close();
      }}
    >
      <section inert={!present}>
        <div className="source-top">
          {page ? (
            <>
              <button ref={back} className="icon" aria-label="返回搜索结果" onClick={() => select(undefined)}>
                <ArrowLeft />
              </button>
              <strong title={page.href}>{host(page)}</strong>
              <a href={page.href} target="_blank" rel="noreferrer">
                新标签页打开
                <ArrowUpRight />
              </a>
            </>
          ) : (
            <>
              <Globe2 />
              <h2>搜索来源</h2>
              <small>{group.items.length}</small>
            </>
          )}
          <button className="icon" aria-label="关闭来源" onClick={close}>
            <X />
          </button>
        </div>
        <div className="source-browser" hidden={!!page}>
          <div className="source-query">
            <Search />
            <input
              type="search"
              placeholder="搜索标题、网站或摘要"
              aria-label="搜索来源"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <select aria-label="按搜索词筛选" value={round} onChange={(e) => setRound(Number(e.target.value))}>
            <option value={-1}>全部来源 · {group.rounds.length} 次搜索</option>
            {group.rounds.map(({ query, urls }, index) => (
              <option key={index} value={index}>
                {index + 1}. {query || '搜索结果'} · {urls.length} 条
              </option>
            ))}
          </select>
          <div className="source-scroll" key={`${round}:${term}`}>
            {!term && !batch && group.rounds.some((step) => step.query || step.note) && (
              <details className="search-trail">
                <summary>搜索过程</summary>
                <ol>
                  {group.rounds.map(({ note, query }, i) => (
                    <li key={i}>
                      {note && <p>{note}</p>}
                      <button onClick={() => setRound(i)}>
                        {query || `第 ${i + 1} 次搜索`}
                        <ChevronRight />
                      </button>
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {batch && (
              <div className="search-trail">
                {batch.note && <p>{batch.note}</p>}
                {batch.query}
              </div>
            )}
            <Results
              items={matches}
              choose={(url) => {
                lastLink.current = document.activeElement as HTMLElement;
                select(url);
              }}
              collect={collect && ((item) => collect(group, item))}
            />
          </div>
        </div>
        {source && collect && (
          <div className="paper-commands source-commands">
            <button type="button" onClick={() => collect(group, source)}>
              <BookmarkPlus aria-hidden="true" />
              收藏此来源
            </button>
          </div>
        )}
        {page && <SourcePage key={page.href} page={page} source={source} />}
      </section>
    </motion.dialog>
  );
}
