import { memo, useEffect, useMemo, useState } from 'react';
import type { HLJSApi } from 'highlight.js';
import { WrapText } from 'lucide-react';
import { CopyButton } from './CopyButton.tsx';

const names: Record<string, string> = {
  js: 'JavaScript', javascript: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript',
  jsx: 'JSX', tsx: 'TSX', py: 'Python', python: 'Python', html: 'HTML', css: 'CSS', xml: 'XML',
  sql: 'SQL', json: 'JSON', yaml: 'YAML', yml: 'YAML', md: 'Markdown', markdown: 'Markdown',
  c: 'C', cpp: 'C++', csharp: 'C#', java: 'Java', go: 'Go', rust: 'Rust', ruby: 'Ruby', php: 'PHP',
  powershell: 'PowerShell', ps1: 'PowerShell', pwsh: 'PowerShell', dockerfile: 'Dockerfile',
  bash: 'Bash', sh: 'Shell', shell: 'Shell', mermaid: 'Mermaid', text: '纯文本',
};

let loading: Promise<HLJSApi> | undefined;
function loadHighlighter() {
  return loading ??= Promise.all([
    import('highlight.js/lib/common'),
    import('highlight.js/lib/languages/powershell'),
    import('highlight.js/lib/languages/dockerfile'),
  ]).then(([{ default: hljs }, powershell, dockerfile]) => {
    hljs.registerLanguage('powershell', powershell.default);
    hljs.registerLanguage('dockerfile', dockerfile.default);
    hljs.registerAliases(['pwsh', 'ps1'], { languageName: 'powershell' });
    return hljs;
  });
}

const diagramHeader = /^(?:(?:graph|flowchart)\s+(?:TD|TB|BT|LR|RL)|stateDiagram(?:-v2)?|sequenceDiagram|classDiagram|erDiagram|xychart(?:-beta)?)\b/i;
export function isDiagram(raw: string) {
  return diagramHeader.test(raw.replace(/^\s*%%[^\n]*$/gm, '').trimStart());
}

type Props = { raw: string; language: string; live?: boolean };
export const CodeBlock = memo(function CodeBlock({ raw, language, live }: Props) {
  const [wrap, setWrap] = useState(false);
  const [engine, setEngine] = useState<HLJSApi>();
  const [failed, setFailed] = useState(false);
  const plain = ['text', 'txt', 'plaintext', 'mermaid'].includes(language) || raw.length > 80000;
  useEffect(() => {
    if (plain) return;
    let active = true;
    loadHighlighter().then(
      highlighter => { if (active) setEngine(highlighter); },
      () => { if (active) setFailed(true); }
    );
    return () => { active = false; };
  }, [plain]);
  const result = useMemo(() => {
    if (!engine || plain) return;
    if (language) {
      const syntax = language === 'tsx' ? 'typescript' : language === 'jsx' ? 'javascript' : language;
      if (engine.getLanguage(syntax)) return engine.highlight(raw, { language: syntax, ignoreIllegals: true });
      return;
    }
    if (live || raw.length > 12000) return;
    const guess = engine.highlightAuto(raw, ['python', 'javascript', 'typescript', 'sql', 'json', 'xml', 'bash', 'java', 'css', 'powershell']);
    return guess.relevance >= 5 ? guess : undefined;
  }, [engine, language, raw, plain, live]);
  const id = language || result?.language || 'text';
  const label = Object.hasOwn(names, id) ? names[id] : id;
  return (
    <div className="code-block">
      <div>
        <span className="code-language">{label}</span>
        <button type="button" className="wrap-code" title="自动换行" aria-label="自动换行"
          aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText /></button>
        <CopyButton text={raw} />
      </div>
      {failed && <small role="status">语法高亮加载失败，已显示原文。</small>}
      <pre className={wrap ? 'code-wrapped' : undefined} tabIndex={0}>
        {result ? <code dangerouslySetInnerHTML={{ __html: result.value }} /> : <code>{raw}</code>}
      </pre>
    </div>
  );
});

async function diagramSource(raw: string) {
  if (raw.length > 12000 || raw.split(/[\n;]/).length > 180) throw new Error('图表过大，请拆分后查看。');
  const source = raw.replace(/^\s*%%[^\n]*$/gm, '').trim();
  if (!diagramHeader.test(source)) throw new Error('暂不支持此图表类型。');
  const [{ renderMermaidSVG }, { default: purifier }] = await Promise.all([import('beautiful-mermaid'), import('dompurify')]);
  const svg = renderMermaidSVG(source, {
    bg: '#fffefa', fg: '#203e36', line: '#718e81', accent: '#b95430', surface: '#eef3ec',
    border: '#92ab9c', muted: '#50645c', font: 'system-ui', transparent: true,
  });
  // 图表只作为图片加载，禁止执行脚本、点击跳转或引入远程字体和图片。
  const clean = purifier.sanitize(svg.replace(/@import[^\n]+/gi, ''), {
    RETURN_DOM_FRAGMENT: true, USE_PROFILES: { svg: true },
    FORBID_TAGS: ['foreignObject', 'image', 'use', 'a', 'script', 'animate', 'set'],
    FORBID_ATTR: ['href', 'xlink:href'],
  });
  const image = clean?.firstElementChild;
  if (!(image instanceof SVGSVGElement)) throw new Error('无法生成图表。');
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(image));
}

export const Diagram = memo(function Diagram({ raw }: { raw: string }) {
  const [src, setSrc] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    diagramSource(raw).then(
      (image) => { if (active) setSrc(image); },
      (reason) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); }
    );
    return () => { active = false; };
  }, [raw]);
  if (error) return <><small role="status">图表未能显示：{error}</small><CodeBlock raw={raw} language="mermaid" /></>;
  if (!src) return <pre aria-busy="true"><code>{raw}</code></pre>;
  return (
    <div className="diagram">
      <div className="diagram-scroll" tabIndex={0}>
        <img src={src} alt="Mermaid 图表" onError={() => setError('无法读取生成的图片。')} />
      </div>
      <details><summary>Mermaid 源码</summary><CodeBlock raw={raw} language="mermaid" /></details>
    </div>
  );
});
