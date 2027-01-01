import { Children, Component, isValidElement, memo, useContext, useId, type ComponentProps, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import gfm from 'remark-gfm';
import { presentation } from '@shared/visual/content.ts';
import { AnswerContext, Clip } from './Clip.tsx';
import { CodeBlock, Diagram, isDiagram } from './CodeBlock.tsx';
import { Formula, InlineCode } from './Formula.tsx';
import { mathSyntax } from './mathSyntax.ts';
import { alignNumbers, DataTable, listView, readTable } from './DataTable.tsx';
import { chartOptions } from '@shared/visual/table.ts';
import { parseMarkdownTable, scanMarkdown } from '@shared/visual/resource.ts';
import { CopyButton } from './CopyButton.tsx';
import { Block, Checklist } from './Block.tsx';
import { MarkdownFigure, MarkdownImage, Photo } from './Pictures.tsx';
import { chineseStrong } from './chineseStrong.ts';
import { pictureLayout, textWidth } from './pictureLayout.ts';
import type { DisplayPart } from './searchGroups.ts';
import { Citation, Sources } from './Sources.tsx';

const View = memo(function View({
  raw,
  source,
  storageKey,
  offset,
}: {
  raw: string;
  source: string;
  storageKey: string;
  offset?: number;
}) {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  const result = presentation.safeParse(input);
  if (result.success) {
    const block = result.data;
    return (
      <Clip kind={block.type} source={source} offset={offset} title={'title' in block ? block.title : undefined}>
        <Block block={block} storageKey={storageKey} />
      </Clip>
    );
  }
  return (
    <details>
      <summary>内容格式不完整，查看原文</summary>
      <pre>{raw}</pre>
    </details>
  );
});

function Fence({ node, children }: ComponentProps<'pre'> & ExtraProps) {
  const { identity, snapshotId, live, raw: markdown } = useContext(AnswerContext);
  const code = node?.children[0];
  if (code?.type !== 'element') return <pre>{children}</pre>;
  const raw = code.children[0]?.type === 'text' ? code.children[0].value : '';
  const language = String(code.properties.className ?? '').replace(/^language-/, '').toLowerCase();
  const offset = node?.position?.start.offset;
  if (language === 'view') {
    if (live) {
      return (
        <div className="typesetting" role="status">
          <svg viewBox="0 0 48 34" aria-hidden="true">
            <ellipse cx="23" cy="32" rx="21" ry="1.5" fill="currentColor" opacity=".15" />
            <g className="typesetting-chick">
              <image href="/moji.svg" x="1" y="2" width="31" height="31" />
              <path fill="#272f2e" d="M26 18Q30 8 40 12Q37 17 26 20Z" />
            </g>
            <g className="typesetting-ball" stroke="#542f23" strokeWidth="1" fill="none">
              <circle cx="39" cy="19" r="7" fill="#ed763c" />
              <path d="M32 19h14M39 12v14M34 14q5 5 0 10M44 14q-5 5 0 10" />
            </g>
          </svg>
          正在排版…
        </div>
      );
    }
    const source = markdown?.slice(offset, node?.position?.end.offset);
    if (!source || scanMarkdown(source)[0]?.kind !== 'fence') return <pre>{children}</pre>;
    return <View raw={raw} source={source} storageKey={`talk:check:${snapshotId ?? `${identity}:${offset}`}`} offset={offset} />;
  }
  if (!live && (language === 'mermaid' || (!language && isDiagram(raw)))) {
    return (
      <Clip kind="diagram" end={node?.position?.end.offset} offset={offset} keywords={raw}>
        <Diagram key={raw} raw={raw} />
      </Clip>
    );
  }
  if (['math', 'latex', 'tex'].includes(language) && !live) {
    const source = raw.trim();
    const wrapped = (source.startsWith('$$') && source.endsWith('$$')) ||
      (source.startsWith('\\[') && source.endsWith('\\]'));
    return <Formula tex={wrapped ? source.slice(2, -2).trim() : source} display offset={offset} />;
  }
  return (
    <Clip kind="code" end={node?.position?.end.offset} offset={offset}>
      <CodeBlock language={language} raw={raw} live={live} />
    </Clip>
  );
}

function List({ node, children, ...props }: ComponentProps<'ul'> & ExtraProps) {
  const { identity, snapshotId, live } = useContext(AnswerContext);
  const list = <ul {...props}>{children}</ul>;
  if (!props.className?.includes('contains-task-list')) {
    const chart = node && !live ? listView(node) : undefined;
    if (!chart) return list;
    return (
      <Clip end={node?.position?.end.offset} kind={chart.options[0] === 'timeline' ? 'timeline' : 'diagram'} offset={node?.position?.start.offset}>
        <DataTable data={chart} list>{list}</DataTable>
      </Clip>
    );
  }
  const items: ReactNode[] = [];
  const initial: boolean[] = [];
  for (const child of Children.toArray(children)) {
    if (typeof child === 'string' && !child.trim()) continue;
    if (!isValidElement<ComponentProps<'li'>>(child) || child.type !== 'li') return list;
    let line = Children.toArray(child.props.children).filter((v) => v !== '\n');
    if (line.length === 1 && isValidElement<ComponentProps<'p'>>(line[0]) && line[0].type === 'p') {
      line = Children.toArray(line[0].props.children);
    }
    const [box, ...content] = line;
    if (!isValidElement<ComponentProps<'input'>>(box) || box.type !== 'input' || box.props.type !== 'checkbox')
      return list;
    if (content.some((v) => isValidElement(v) && typeof v.type !== 'string' && v.type !== Emphasis && v.type !== InlineCode)) return list;
    initial.push(Boolean(box.props.checked));
    items.push(content);
  }
  const offset = node?.position?.start.offset;
  const key = `talk:tasks:${snapshotId ?? `${identity}:${offset}`}`;
  return (
    <Clip kind="checklist" end={node?.position?.end.offset} offset={offset}>
      <Checklist key={key} storageKey={key} title="待办事项" items={items} initial={initial} />
    </Clip>
  );
}

function Emphasis({ node, children }: ComponentProps<'strong'> & ExtraProps) {
  const long = node && textWidth(node) > 32;
  return <strong className={long ? 'extended-emphasis' : undefined}>{children}</strong>;
}

function Table({ node, children, className }: ComponentProps<'table'> & ExtraProps) {
  const { live, raw } = useContext(AnswerContext);
  const offset = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  const rawTable = !live && raw && offset !== undefined && end !== undefined ? raw.slice(offset, end) : undefined;
  const parsed = rawTable ? parseMarkdownTable(rawTable) : undefined;
  const data = node && !live ? readTable(node) : undefined;
  if (
    data && data.headers.length === 2 &&
    /^(颜色|色名|名称|颜色名称|色彩|色彩名称|name|colou?r( name)?)$/i.test(data.headers[0]) &&
    /(色值|色号|hex|颜色代码|颜色值|#rrggbb)/i.test(data.headers[1])
  ) {
    const items = data.rows.map(([label, value]) => ({ label, value }));
    const result = presentation.safeParse({ type: 'palette', items });
    if (result.success) return <Clip kind="palette" end={node?.position?.end.offset} offset={offset}><Block block={result.data} /></Clip>;
  }
  const chart = data && chartOptions(parsed ?? data);
  const table = <div className="grid-wrap"><table className={className}>{children}</table></div>;
  const view = chart?.options[0];
  const kind = view === 'steps' ? 'timeline' : view === 'timeline' || view === 'metrics' || view === 'bars' || view === 'diagram'
    ? view : 'table';
  const display = chart ?? (parsed && { ...parsed, columns: [], options: ['table' as const] });
  return (
    <Clip kind={kind} end={end} offset={offset} keywords={chart ? '图表 表格 ' + chart.headers.join(' ') : undefined}>
      {display ? <DataTable data={display}>{table}</DataTable> : table}
    </Clip>
  );
}

const markdownComponents: Components = {
  strong: Emphasis,
  code: InlineCode,
  a: ({ node, href, children, ...props }) =>
    href?.startsWith('#') ? (
      <a {...props} href={href}>{children}</a>
    ) : node?.children.some((child) => child.type === 'element' && child.tagName === 'img') ? (
      <>
        {children}
        <Citation href={href}>查看来源</Citation>
      </>
    ) : (
      <Citation href={href}>{children}</Citation>
    ),
  img: MarkdownImage,
  figure: MarkdownFigure,
  ul: List,
  table: Table,
  pre: Fence,
};

class AnswerBoundary extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: Error) {
    console.error('回答排版失败', error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <>
        <p role="alert">
          这条回答暂时无法排版，已显示原文。{' '}
          <button type="button" onClick={() => this.setState({ failed: false })}>重新排版</button>
        </p>
        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{this.props.text}</div>
      </>
    );
  }
}

export function AnswerMarkdown({ text }: { text: string }) {
  const { identity, live } = useContext(AnswerContext);
  const prefix = 'moji-' + useId().replace(/[^\w-]/g, '') + '-';
  return (
    <AnswerBoundary key={live ? 'live' : identity} text={text}>
      <Markdown
        skipHtml
        remarkPlugins={[gfm, mathSyntax]}
        remarkRehypeOptions={{ clobberPrefix: prefix, footnoteLabel: '注释', footnoteBackLabel: '返回正文' }}
        rehypePlugins={[chineseStrong, [alignNumbers, { prefix, live }], [pictureLayout, { live }]]}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    </AnswerBoundary>
  );
}

export const Answer = memo(
  function Answer({
    part,
    live,
    identity,
    preference,
  }: {
    part: Exclude<DisplayPart, { type: 'user' }>;
    live: boolean;
    identity: string;
    preference?: string;
  }) {
    if (part.type === 'error') return <p role="alert">{part.text}</p>;
    if (part.type === 'export') return null;
    return (
      <AnswerContext.Provider value={{ identity, live, raw: part.type === 'assistant' ? part.text : undefined, materialView: preference }}>
        {part.type === 'image' ? (
          <Clip kind="image" media={part} title={part.alt} source={`![${part.alt}](${part.src})`}>
            <Photo key={part.src} item={part} caption />
          </Clip>
        ) : part.type === 'sources' ? (
          <Sources group={part} />
        ) : (
          <article className="answer" data-message={part.messageId} data-committed={!live}>
            <AnswerMarkdown text={part.text} />
            {!live && <CopyButton className="copy-answer" text={part.text} label="复制原文" />}
          </article>
        )}
      </AnswerContext.Provider>
    );
  },
  (a, b) => {
    if (a.identity !== b.identity || a.live !== b.live || a.preference !== b.preference) return false;
    if (a.part === b.part) return true;
    return a.part.type === 'assistant' && b.part.type === 'assistant' && a.part.text === b.part.text;
  }
);
