import { Children, isValidElement, memo, useContext, type ComponentProps, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import gfm from 'remark-gfm';
import { CopyButton } from './CopyButton.tsx';
import { Block, Checklist } from './Block.tsx';
import { MarkdownFigure, MarkdownImage, Photo } from './Pictures.tsx';
import { pictureLayout, textWidth } from './pictureLayout.ts';
import { presentation } from '../../../shared/presentation.ts';
import type { DisplayPart } from './searchGroups.ts';
import { Citation, Sources } from './Sources.tsx';
import { AnswerContext, Clip } from './Clip.tsx';

const View = memo(function View({
  raw,
  live,
  storageKey,
  offset,
}: {
  raw: string;
  live: boolean;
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
      <Clip kind={block.type} offset={offset} title={'title' in block ? block.title : undefined}>
        <Block block={block} storageKey={storageKey} />
      </Clip>
    );
  }
  if (live)
    return (
      <div className="typesetting" role="status">
        正在排版…
      </div>
    );
  return (
    <details>
      <summary>内容格式不完整，查看原文</summary>
      <pre>{raw}</pre>
    </details>
  );
});

function Fence({ node, children }: ComponentProps<'pre'> & ExtraProps) {
  const { identity, live } = useContext(AnswerContext);
  const code = node?.children[0];
  if (code?.type !== 'element') return <pre>{children}</pre>;
  const raw = code.children[0]?.type === 'text' ? code.children[0].value : '';
  const language = String(code.properties.className ?? '').replace(/^language-/, '');
  const offset = node?.position?.start.offset;
  if (language === 'view') {
    return <View raw={raw} live={live} storageKey={`talk:check:${identity}:${offset}`} offset={offset} />;
  }
  return (
    <Clip kind="code" offset={offset}>
      <div className="code-block">
        <div>
          <span>{language || 'text'}</span>
          <CopyButton text={raw} />
        </div>
        <pre>{children}</pre>
      </div>
    </Clip>
  );
}

function List({ node, children, ...props }: ComponentProps<'ul'> & ExtraProps) {
  const { identity } = useContext(AnswerContext);
  const list = <ul {...props}>{children}</ul>;
  if (!props.className?.includes('contains-task-list')) return list;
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
    if (content.some((v) => isValidElement(v) && typeof v.type !== 'string' && v.type !== Emphasis)) return list;
    initial.push(Boolean(box.props.checked));
    items.push(content);
  }
  const offset = node?.position?.start.offset;
  const key = `talk:tasks:${identity}:${offset}`;
  return (
    <Clip kind="checklist" offset={offset}>
      <Checklist key={key} storageKey={key} title="待办事项" items={items} initial={initial} />
    </Clip>
  );
}

type ElementNode = NonNullable<ExtraProps['node']>;

function Emphasis({ node, children }: ComponentProps<'strong'> & ExtraProps) {
  const long = node && textWidth(node) > 32;
  return <strong className={long ? 'extended-emphasis' : undefined}>{children}</strong>;
}
function elements(node: ElementNode) {
  return node.children.filter((child) => child.type === 'element');
}
function cellText(cell: ElementNode): string {
  if (cell.children.length !== 1) return '';
  const child = cell.children[0];
  if (child.type === 'text') return child.value.trim();
  if (child.type === 'element' && ['code', 'strong', 'em'].includes(child.tagName)) return cellText(child);
  return '';
}
function Table({ node, children }: ComponentProps<'table'> & ExtraProps) {
  const { live } = useContext(AnswerContext);
  const offset = node?.position?.start.offset;
  const table = (
    <Clip kind="table" offset={offset}>
      <div className="grid-wrap">
        <table>{children}</table>
      </div>
    </Clip>
  );
  if (!node || live) return table;
  const [head, body] = elements(node);
  if (!head || !body) return table;
  const headers = elements(head).flatMap(elements).map(cellText);
  if (
    headers.length !== 2 ||
    !/^(颜色|色名|名称|颜色名称|色彩|色彩名称|name|colou?r( name)?)$/i.test(headers[0]) ||
    !/(色值|色号|hex|颜色代码|颜色值|#rrggbb)/i.test(headers[1])
  )
    return table;
  const items = elements(body).map((row) => {
    const [label, value] = elements(row).map(cellText);
    return { label, value };
  });
  const result = presentation.safeParse({ type: 'palette', items });
  return result.success ? (
    <Clip kind="palette" offset={offset}>
      <Block block={result.data} />
    </Clip>
  ) : (
    table
  );
}
const markdownComponents: Components = {
  strong: Emphasis,
  a: ({ node, href, children }) =>
    node && elements(node).some((child) => child.tagName === 'img') ? (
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

export const Answer = memo(
  function Answer({
    part,
    live,
    identity,
  }: {
    part: Exclude<DisplayPart, { type: 'user' }>;
    live: boolean;
    identity: string;
  }) {
    if (part.type === 'error') return <p role="alert">{part.text}</p>;
    return (
      <AnswerContext.Provider value={{ identity, live }}>
        {part.type === 'image' ? (
          <Clip kind="image" title={part.alt}>
            <Photo key={part.src} item={part} caption />
          </Clip>
        ) : part.type === 'sources' ? (
          <Sources group={part} />
        ) : (
          <article className="answer" data-committed={!live}>
            <Markdown
              skipHtml
              remarkPlugins={[gfm]}
              rehypePlugins={[[pictureLayout, { live }]]}
              components={markdownComponents}
            >
              {part.text}
            </Markdown>
            {!live && <CopyButton className="copy-answer" text={part.text} label="复制原文" />}
          </article>
        )}
      </AnswerContext.Provider>
    );
  },
  (a, b) => {
    if (a.identity !== b.identity || a.live !== b.live) return false;
    if (a.part === b.part) return true;
    return a.part.type === 'assistant' && b.part.type === 'assistant' && a.part.text === b.part.text;
  }
);
