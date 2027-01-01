import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { kinds, type Card, type Entry, type Register, type SavedCard } from './Clip.tsx';
import { Reader } from './Sources.tsx';
import { pinKey, readPins } from './pinStorage.ts';
import { useRemembered, useWindowMemory } from '../workbench/windowMemory.tsx';

type Source = {
  main: HTMLElement;
  cards: Card[];
  aliases: Map<string, string>;
  previous?: { pins: string[]; notice: string };
  notice: string;
};
type Publish = (session: string, source?: Source) => void;
export const CardRegistry = createContext<Publish | null>(null);

function indexCards(root: HTMLElement, entries: Map<HTMLElement, Entry>, session: string) {
  const cards: Card[] = [];
  let turn = 0,
    question = '',
    heading = '',
    origin = '',
    notice = '';
  for (const node of root.querySelectorAll<HTMLElement>(
    '.question, .answer > :is(h1,h2,h3,h4,h5,h6), .answer > .illustrated > :first-child, [data-clip]'
  )) {
    if (node.closest('.turn-extras')) continue;
    if (node.matches('.question')) {
      turn++;
      question = node.textContent?.trim() ?? '';
      origin ||= question.slice(0, 42);
      heading = '';
    } else if (node.hasAttribute('data-clip')) {
      const entry = entries.get(node);
      if (!entry) continue;
      const { id, kind, title, media, source, keywords, children } = entry;
      const content = media ?? source;
      if (content === undefined) {
        notice = '部分内容缺少原文，无法加入内容库。';
        continue;
      }
      const label = kinds[kind][0];
      const columns = Array.from(node.querySelectorAll('th'), (th) => th.textContent).join(' · ');
      const name = title || heading || columns || question.slice(0, 60) || label;
      const search = [label, name, heading, question, node.textContent, keywords, `第${turn}轮`]
        .join(' ')
        .toLowerCase();
      cards.push({ id, session, origin: origin || '未命名对话', kind, turn, name, content, search, children });
    } else heading = node.textContent?.trim() ?? '';
  }
  return { cards, notice };
}

// 正文只发布当前已提交的块。卸载时释放节点和阅读器，不更改现场的固定记录。
export function useCardSource(session: string, main: HTMLElement | null, aliases: Map<string, string>) {
  const publish = useContext(CardRegistry)!;
  const reader = useContext(Reader);
  const previous = useWindowMemory()?.data.view.boardPins as Source['previous'];
  const entries = useRef(new Map<HTMLElement, Entry>());
  const [revision, refresh] = useState(0);
  const register = useCallback<Register>((entry) => {
    entries.current.set(entry.node, entry);
    refresh((n) => n + 1);
    return () => {
      entries.current.delete(entry.node);
      refresh((n) => n + 1);
    };
  }, []);
  useLayoutEffect(() => {
    if (!main) return;
    const { cards, notice } = indexCards(main, entries.current, session);
    for (const card of cards) card.children = createElement(Reader.Provider, { value: reader }, card.children);
    publish(session, { main, cards, aliases, previous, notice });
  }, [revision, publish, session, main, aliases, reader, previous]);
  useLayoutEffect(() => () => publish(session), [publish, session, main]);
  return register;
}

// 明确选取可保存字段，避免把 React 元素、正文节点和整段提问写进 IndexedDB。
function snapshot({ id, session, origin, kind, turn, name, content }: Card): SavedCard {
  if (typeof content !== 'string' && 'src' in content) {
    const { src, alt, source, thumbnail } = content;
    content = { src, alt, source, thumbnail };
  }
  return { id, session, origin, kind, turn, name, content };
}

function restore(card: SavedCard): Card {
  const { content, kind, name, turn } = card;
  const text =
    typeof content === 'string'
      ? content
      : 'src' in content
        ? content.alt
        : content.items.map((s) => s.title).join(' ');
  return { ...card, search: `${kinds[kind][0]} ${name} 第${turn}轮 ${text}`.toLowerCase() };
}

type Board = { cards: SavedCard[]; imported: string[] };
const empty: Board = { cards: [], imported: [] };

// 旧窗口只保存了 ID。正文首次就绪时转成现场快照，之后不再回填已取消的卡片。
function importPins(board: Board, sources: Map<string, Source>, byId: Map<string, Card>) {
  const imported = new Set(board.imported);
  const records = new Map(board.cards.map((card) => [card.id, card]));
  for (const [session, source] of sources) {
    if (imported.has(session) || !source.cards.length) continue;
    const ids = source.previous?.pins ?? readPins(pinKey(session));
    for (const raw of ids) {
      const id = source.aliases.get(raw) ?? raw;
      const card = byId.get(id);
      if (card && !records.has(id)) records.set(id, snapshot(card));
    }
    imported.add(session);
  }
  if (imported.size === board.imported.length) return board;
  return { cards: [...records.values()], imported: [...imported] };
}

export function useCards(titles: ReadonlyMap<string, string | null>) {
  const [sources, setSources] = useState(new Map<string, Source>());
  const [board, setBoard] = useRemembered<Board>('board', empty);
  const [error, report] = useState('');
  const publish = useCallback<Publish>((session, source) => {
    setSources((current) => {
      const next = new Map(current);
      if (source) next.set(session, source);
      else next.delete(session);
      return next;
    });
  }, []);
  const byId = useMemo(() => {
    const index = new Map<string, Card>();
    for (const { cards } of sources.values()) {
      for (const card of cards) {
        const origin = titles.get(card.session) || card.origin;
        index.set(card.id, origin === card.origin ? card : { ...card, origin });
      }
    }
    for (const saved of board.cards) {
      if (!index.has(saved.id)) index.set(saved.id, restore(saved));
    }
    return index;
  }, [sources, titles, board.cards]);

  useLayoutEffect(() => {
    try {
      const next = importPins(board, sources, byId);
      if (next !== board) setBoard(next);
    } catch (e) {
      report(`无法导入以前的固定记录：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [board, sources, byId, setBoard]);

  const pins = board.cards.map((card) => card.id);
  const pinned = pins.map((id) => byId.get(id)!);
  const notice = error || [...sources.values()].find((source) => source.notice)?.notice;
  function toggle(id: string) {
    const card = byId.get(id);
    if (!card) {
      report('这张卡片已不在当前对话中。');
      return false;
    }
    report('');
    const adding = !pins.includes(id);
    const cards = adding ? [...board.cards, snapshot(card)] : board.cards.filter((record) => record.id !== id);
    setBoard({ ...board, cards });
    return adding;
  }
  function move(index: number, by: number) {
    const cards = [...board.cards];
    [cards[index], cards[index + by]] = [cards[index + by], cards[index]];
    setBoard({ ...board, cards });
  }
  return { publish, sources, byId, cards: [...byId.values()], pins, pinned, notice, report, toggle, move };
}
