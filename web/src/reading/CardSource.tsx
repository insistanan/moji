import { createContext, memo, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnswerMarkdown } from './Answer.tsx';
import { AnswerContext, RegisterContext, type Card, type SavedCard } from './Clip.tsx';
import { Photo } from './Pictures.tsx';
import { SourceReader, Sources } from './Sources.tsx';
import { useCardSource } from './useCards.ts';

// 导出依赖原对话的正文、工作区摘录和搜索来源，不随内容库合并。
export const ExportSlot = createContext<HTMLElement | null>(null);

export function CardSource({
  session,
  central,
  main,
  aliases,
  children,
  exportTool,
}: {
  session: string;
  central: boolean;
  main: HTMLElement | null;
  aliases: Map<string, string>;
  children: ReactNode;
  exportTool: ReactNode;
}) {
  const register = useCardSource(session, main, aliases);
  const slot = useContext(ExportSlot);
  return (
    <>
      <RegisterContext.Provider value={register}>{children}</RegisterContext.Provider>
      {central && slot && createPortal(exportTool, slot)}
    </>
  );
}

function Snapshot({ card }: { card: SavedCard }) {
  const { content, id } = card;
  if (typeof content === 'string') {
    return (
      <AnswerContext.Provider value={{ identity: id, snapshotId: id, live: false, raw: content }}>
        <AnswerMarkdown text={content} />
      </AnswerContext.Provider>
    );
  }
  if ('src' in content) return <Photo item={content} />;
  return (
    <SourceReader groups={new Map([[content.first, content]])} links={new Map()}>
      <Sources group={content} />
    </SourceReader>
  );
}

export const CardBody = memo(function CardBody({ card }: { card: Card }) {
  return <div className={`answer card-body body-${card.kind}`}>{card.children ?? <Snapshot card={card} />}</div>;
});
