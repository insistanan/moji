import { useMemo } from 'react';
import { GitFork, Undo2 } from 'lucide-react';
import { toolKind, type Page, type Settings, type UserMessage } from '../../../shared/contracts.ts';
import { Mark } from '../ui/Mark.tsx';
import { Answer } from '../reading/Answer.tsx';
import { CopyButton } from '../reading/CopyButton.tsx';
import { UserPictures } from '../reading/Pictures.tsx';
import { ContentDesk } from '../reading/ContentDesk.tsx';
import { SourceReader } from '../reading/Sources.tsx';
import { groupSearch } from '../reading/searchGroups.ts';
import { HtmlExport } from '../export/HtmlExport.tsx';

const labels: Record<string, string> = {
  web_search: '搜索网页',
  web_read: '读取网页',
  image_generate: '生成图片',
  image_edit: '编辑图片',
};

export interface RewindTarget {
  message: UserMessage;
  messageId: string;
  leafId: string;
}
interface Props {
  page: Page;
  settings?: Settings;
  busy: boolean;
  disconnected: boolean;
  needsSetup: boolean;
  rewind: (target: RewindTarget) => void;
  fork: (id: string) => void;
  approve: (allow: boolean) => void;
}

export function Conversation({ page, settings, busy, disconnected, needsSetup, rewind, fork, approve }: Props) {
  const { id, parts, run: running, pending } = page;
  const imageApproval = pending && toolKind(pending.toolName) === 'image';
  const content = useMemo(() => groupSearch(parts, id), [parts, id]);
  return (
    <>
      <SourceReader groups={content.groups} links={content.links}>
        <ContentDesk
          session={id}
          aliases={content.aliases}
          exportTool={<HtmlExport groups={content.groups} chat={settings?.chat} />}
        >
          {content.display.map(({ part, index }) =>
            part.type === 'user' ? (
              <div key={part.messageId ?? index} className="question-wrap" tabIndex={0}>
                <div className="question-anchor">
                  <div className="question-actions" role="group" aria-label="消息操作">
                    <CopyButton text={part.text} images={part.images} compact />
                    <button
                      className="rewind"
                      disabled={busy || !!running || !part.messageId || !page.leafId || disconnected}
                      title={running ? '请先停止当前回复' : '撤回到此处'}
                      onClick={() =>
                        part.messageId &&
                        page.leafId &&
                        rewind({ message: part, messageId: part.messageId, leafId: page.leafId })
                      }
                    >
                      <Undo2 />
                      撤回到此处
                    </button>
                    <button
                      disabled={busy || !part.messageId || disconnected}
                      title="复制到这条消息，在新对话中继续"
                      onClick={() => part.messageId && fork(part.messageId)}
                    >
                      <GitFork />
                      Fork
                    </button>
                  </div>
                </div>
                {part.images.length ? (
                  <div className="question with-images">
                    <UserPictures images={part.images} identity={content.keys[index]} />
                    {part.text && <span className="question-text">{part.text}</span>}
                  </div>
                ) : (
                  <div className="question">{part.text}</div>
                )}
              </div>
            ) : (
              <Answer key={content.keys[index]} identity={content.keys[index]} live={false} part={part} />
            )
          )}
          {page.text && (
            <Answer
              key={content.keys[page.parts.length]}
              identity={content.keys[page.parts.length]}
              live
              part={{ type: 'assistant', text: page.text }}
            />
          )}
        </ContentDesk>
      </SourceReader>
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
            {imageApproval
              ? '开启后，本对话可自动生图和改图。'
              : '开启后，本对话可自动搜索和读取网页。'}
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
      {page.error && <p role="alert"><span className="ink-faint" aria-hidden="true" />{page.error}</p>}
    </>
  );
}
