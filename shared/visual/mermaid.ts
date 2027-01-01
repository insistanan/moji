// 受控 Mermaid 图表：仅允许编译器实际支持的图表类型，限制源码规模。
export const mermaidLimits = { chars: 12000, lines: 180 } as const;
export const mermaidTypeList =
  'flowchart/graph TD|TB|LR|RL|BT、stateDiagram(-v2)、sequenceDiagram、classDiagram、erDiagram、xychart(-beta)';

const header = /^(?:(?:graph|flowchart)\s+(?:TD|TB|BT|LR|RL)|stateDiagram(?:-v2)?|sequenceDiagram|classDiagram|erDiagram|xychart(?:-beta)?)\b/i;

export function normalizeMermaid(code: string) {
  return code.replace(/^\s*%%[^\n]*$/gm, '').trim();
}

export function isSupportedMermaid(code: string) {
  return header.test(normalizeMermaid(code));
}

export function mermaidTooLarge(code: string) {
  return code.length > mermaidLimits.chars || code.split(/[\n;]/).length > mermaidLimits.lines;
}
