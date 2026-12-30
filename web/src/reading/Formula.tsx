import { memo, useMemo, type ComponentProps } from 'react';
import type { ExtraProps } from 'react-markdown';
import katex from 'katex';
import { Clip } from './Clip.tsx';
import { CopyButton } from './CopyButton.tsx';

// 使用浏览器原生 MathML，独立 HTML 无需额外脚本、样式表或网络字体。
export const Formula = memo(function Formula({ tex, display, offset }: {
  tex: string;
  display: boolean;
  offset?: number;
}) {
  const markup = useMemo(() => {
    if (tex.length > 8192) return null;
    try {
      return katex.renderToString(tex, {
        displayMode: display, output: 'mathml', trust: false, throwOnError: true,
        maxExpand: 500, maxSize: 20, strict: 'ignore',
      });
    } catch (error) {
      if (error instanceof katex.ParseError || error instanceof RangeError) return null;
      throw error;
    }
  }, [tex, display]);
  const content = markup ? (
    <span className="formula" data-tex={tex} dangerouslySetInnerHTML={{ __html: markup }} />
  ) : (
    <code className="formula-error" title="公式无法排版，显示 LaTeX 原文">{tex}</code>
  );
  if (!display) return content;
  return (
    <Clip inline kind="formula" source={'$$\n' + tex + '\n$$'} offset={offset} keywords={tex}>
      <span className="formula-block">
        <span className="formula-scroll">{content}</span>
        <CopyButton text={tex} label="复制 LaTeX" />
      </span>
    </Clip>
  );
});

export function InlineCode({ node, children, ...props }: ComponentProps<'code'> & ExtraProps) {
  const mode = node?.properties.dataFormula;
  if (mode && typeof children === 'string') {
    return <Formula tex={children} display={mode === 'block'} offset={node?.position?.start.offset} />;
  }
  return <code {...props}>{children}</code>;
}
