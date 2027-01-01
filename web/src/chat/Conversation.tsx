import { Fragment, useContext, useMemo, type ReactNode } from 'react';
import { GitFork, Undo2 } from 'lucide-react';
import { toolKind } from '@shared/chat/tools.ts';
import type { Page } from '@shared/chat/events.ts';
import type { Reading, Source, UserMessage } from '@shared/chat/messages.ts';
import type { Settings } from '@shared/settings/channels.ts';
import { webUrl } from '@shared/urls.ts';
import { DocumentButton } from '../workbench/DocumentReader.tsx';
import { Mark } from '../ui/Mark.tsx';
import { Answer } from '../reading/Answer.tsx';
import { CopyButton } from '../reading/CopyButton.tsx';
import { UserPictures } from '../reading/Pictures.tsx';
import { ContentDesk } from '../reading/ContentDesk.tsx';
import { SourceReader } from '../reading/Sources.tsx';
import { groupSearch, pageKey } from '../reading/searchGroups.ts';
import { ObjectAction, VisualFollowup, kinds } from '../reading/Clip.tsx';
import { ObjectGrip, TransferContext, asMaterial } from '../workbench/References.tsx';
import type { SearchGroup } from '../reading/searchGroups.ts';
import { HtmlExport } from '../export/HtmlExport.tsx';
import { ExportCard } from '../export/ExportCard.tsx';

const labels: Record<string, string> = {
  read: '阅读附件',
  web_search: '搜索网页',
  web_read: '读取网页',
  image_generate: '生成图片',
  image_edit: '编辑图片',
  export_html: '整理网页要点',
};

export interface RewindTarget {
  message: UserMessage;
  messageId: string;
  leafId: string;
}
interface Props {
  page: Page;
  central: boolean;
  main: HTMLElement | null;
  explore: (quote: string) => void;
  relay: (node: string, selection: string) => void;
  actions: (index: number, group?: SearchGroup) => ReactNode;
  settings?: Settings;
  busy: boolean;
  disconnected: boolean;
  needsSetup: boolean;
  rewind: (target: RewindTarget) => void;
  fork: (id: string) => void;
  approve: (allow: boolean) => void;
}

function ConversationStatus({
  page,
  busy,
  settings,
  approve,
  needsSetup,
}: Pick<Props, 'page' | 'busy' | 'settings' | 'approve' | 'needsSetup'>) {
  const { run: running, pending } = page;
  const pendingKind = pending ? toolKind(pending.toolName) : undefined;
  const imageApproval = pendingKind === 'image';
  return (
    <>
      {running && !page.text && !pending && (
        <div role="status" className="status">
          <Mark />
          {labels[page.tool ?? ''] ?? '正在构思'}
        </div>
      )}
      {pending && (
        <form
          className="permission"
          key={`${pending.runId}:${pending.toolCallId}`}
          onSubmit={(e) => {
            e.preventDefault();
            approve(true);
          }}
        >
          <strong>
            {labels[pending.toolName]}
            {imageApproval && ' · 可能产生费用'}
          </strong>
          {pending.toolName === 'image_edit' &&
            (pending.sourceImage ? (
              <a className="edit-source" href={pending.sourceImage.src} target="_blank" rel="noreferrer">
                <img src={pending.sourceImage.src} alt={pending.sourceImage.alt} />
                查看原图 · {pending.sourceImage.alt}
              </a>
            ) : (
              <p role="alert">未找到对应原图，请跳过并重新指定图片。</p>
            ))}
          <p>{pending.summary}</p>
          <small>
            {pendingKind === 'image'
              ? '开启后，本对话可自动生图和改图。'
              : pendingKind === 'search'
                ? '开启后，本对话可自动搜索和读取网页。'
                : ''}
          </small>
          <button type="button" disabled={busy} onClick={() => approve(false)}>
            跳过
          </button>
          <button
            type="submit"
            disabled={busy || !settings || (pending.toolName === 'image_edit' && !pending.sourceImage)}
            className="pill"
          >
            {needsSetup ? '配置并开启' : '允许并开启'}
          </button>
        </form>
      )}
      {page.error && (
        <p role="alert">
          <span className="ink-faint" aria-hidden="true" />
          {page.error}
        </p>
      )}
    </>
  );
}
function QuestionActions({
  part,
  page,
  busy,
  disconnected,
  rewind,
  fork,
}: Pick<Props, 'page' | 'busy' | 'disconnected' | 'rewind' | 'fork'> & {
  part: UserMessage;
}) {
  const running = page.run;
  return (
    <div className="question-anchor">
      <div className="question-actions" role="group" aria-label="消息操作">
        <CopyButton text={part.text} images={part.images} compact />
        <button
          className="rewind"
          disabled={busy || !!running || !part.messageId || !page.leafId || disconnected}
          title={running ? '请先停止当前回复' : '撤回到此处'}
          onClick={() =>
            part.messageId && page.leafId && rewind({ message: part, messageId: part.messageId, leafId: page.leafId })
          }
        >
          <Undo2 />
          撤回到此处
        </button>
        <button
          disabled={busy || !part.messageId || disconnected}
          title="从此处分支"
          onClick={() => part.messageId && fork(part.messageId)}
        >
          <GitFork />
          从此处分支
        </button>
      </div>
    </div>
  );
}

import { WorkspaceSources, workspaceSources } from '../workbench/workspaceSources.ts';

export function Conversation(props: Props) {
  const sources = useMemo(() => workspaceSources(props.page.parts), [props.page.parts]);
  return <WorkspaceSources.Provider value={sources}><ConversationBody {...props} /></WorkspaceSources.Provider>;
}

function ConversationBody({
  page,
  central,
  main,
  actions,
  explore,
  relay,
  settings,
  busy,
  disconnected,
  needsSetup,
  rewind,
  fork,
  approve,
}: Props) {
  const { id, parts } = page;
  const transfer = useContext(TransferContext);
  const content = useMemo(() => groupSearch(parts, id), [parts, id]);
  const readings = useMemo(() => {
    const map = new Map<string, Reading>();
    for (const part of parts) {
      for (const reading of part.readings ?? []) {
        const url = webUrl(reading.url);
        if (url) map.set(pageKey(url), reading);
      }
    }
    return map;
  }, [parts]);
  const documents = useMemo(
    () =>
      new Map(
        parts.flatMap((p) => (p.type === 'user' ? (p.documents ?? []).map((doc) => [doc.id, doc] as const) : []))
      ),
    [parts]
  );
  function collectSource(group: SearchGroup, item: Source) {
    const url = webUrl(item.url);
    const reading = url && readings.get(pageKey(url));
    const material = reading
      ? {
          session: id,
          node: reading.node,
          category: '网页',
          title: reading.title,
          body: `### ${reading.title}\n\n<${reading.url}>\n\n${reading.content}${reading.truncated ? '\n\n（节选）' : ''}`,
        }
      : {
          ...asMaterial(id, { type: 'sources', messageId: group.messageId, items: [item] }),
          title: item.title,
        };
    transfer?.('collect', material);
  }
  function objectActions(index: number) {
    const part = page.parts[index];
    return (kind: keyof typeof kinds, body: string, title?: string, view?: string) => (
      <ObjectGrip
        explore={explore}
        value={{
          body,
          session: id,
          node: part.messageId,
          created: part.createdAt,
          category: kinds[kind][0],
          title: title || kinds[kind][0],
          ...(view ? { view } : {}),
        }}
      />
    );
  }
  function followupFor(index?: number) {
    return (material: { title: string; body: string; category: string }) => {
      const part = index !== undefined ? page.parts[index] : undefined;
      transfer?.('quote', {
        ...material,
        session: id,
        ...(part ? { node: part.messageId, created: part.createdAt } : {}),
      });
    };
  }
  return (
    <>
      <SourceReader collect={transfer ? collectSource : undefined} groups={content.groups} links={content.links}>
        <ContentDesk
          central={central}
          main={main}
          session={id}
          aliases={content.aliases}
          exportTool={
            <HtmlExport
              key={id}
              main={main}
              groups={content.groups}
              chat={settings?.chat}
              settings={settings}
              sessionId={id}
              onAiOpen={(open) => {
                const panel = main?.closest<HTMLElement>('.studio');
                if (panel) panel.classList.toggle('ai-open', open);
              }}
            />
          }
        >
          {content.display.map(({ part, index }) =>
            part.type === 'user' ? (
              <Fragment key={part.messageId ?? index}>
                <div data-message={part.messageId} className="question-wrap" tabIndex={0}>
                  <QuestionActions
                    part={part}
                    page={page}
                    busy={busy}
                    disconnected={disconnected}
                    rewind={rewind}
                    fork={fork}
                  />
                  {part.images.length ? (
                    <div className="question with-images">
                      <ObjectAction.Provider value={objectActions(index)}>
                        <UserPictures images={part.images} identity={content.keys[index]} />
                      </ObjectAction.Provider>
                      {part.text && <span className="question-text">{part.text}</span>}
                    </div>
                  ) : (
                    <div className="question">{part.text}</div>
                  )}
                </div>
                {!!part.documents?.length && (
                  <div className="document-row">
                    {part.documents.map((doc) => (
                      <DocumentButton
                        key={doc.id}
                        doc={doc}
                        relay={relay}
                        session={id}
                        node={part.messageId}
                        explore={explore}
                      />
                    ))}
                  </div>
                )}
                {!!part.locations?.length && (
                  <details className="document-sources">
                    <summary>已查阅原文 · {part.locations.length} 处</summary>
                    {part.locations.map((location, i) => {
                      const doc = documents.get(location.id);
                      return (
                        doc && (
                          <DocumentButton
                            key={i}
                            doc={doc}
                            relay={relay}
                            location={location}
                            session={id}
                            node={part.messageId}
                            explore={explore}
                          />
                        )
                      );
                    })}
                  </details>
                )}
                {actions(index)}
              </Fragment>
            ) : part.type === 'export' ? (
              <Fragment key={content.keys[index]}>
                <ExportCard sessionId={id} card={part.card} chat={settings?.chat} settings={settings} />
              </Fragment>
            ) : (
              <Fragment key={content.keys[index]}>
                <VisualFollowup.Provider value={followupFor(index)}>
                  <ObjectAction.Provider value={objectActions(index)}>
                    <Answer identity={content.keys[index]} live={false} part={part} />
                  </ObjectAction.Provider>
                </VisualFollowup.Provider>
                {actions(index, content.groups.get(index))}
              </Fragment>
            )
          )}
          {page.text && (
            <VisualFollowup.Provider value={followupFor(undefined)}>
              <Answer
                key={content.keys[page.parts.length]}
                identity={content.keys[page.parts.length]}
                live
                part={{ type: 'assistant', text: page.text }}
              />
            </VisualFollowup.Provider>
          )}
        </ContentDesk>
      </SourceReader>
      <ConversationStatus page={page} busy={busy} settings={settings} approve={approve} needsSetup={needsSetup} />
    </>
  );
}
