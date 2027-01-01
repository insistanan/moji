import { mermaidTypeList } from '@shared/export/mermaid.ts';

// 对话正文与整理稿共用的图文约定，跟随阅读端实际支持的渲染能力。
export const visualGuide = `能图则图：流程、结构、关系、状态用 \`\`\`mermaid 代码块（${mermaidTypeList}）；公式用 $...$、$$...$$ 或 math 代码块；数据用列名清楚、单位一致的 Markdown 表格；短列表写成“标签：内容”的 Markdown 列表。表格与列表在条件满足时会自动转成图表；需要指定图表类型或版式时用 view 代码块，时间顺序用 timeline、关键指标用 metrics、同单位数值比较用 bars、2–3 个方案取舍用 comparison、色板用 palette、清单用 checklist。待办写成 - [ ]，色板写成“名称 | 色值”两列表格（#RRGGBB）。
每个 view 代码块写一个 JSON 对象：
timeline（1–8 项）：{"type":"timeline","items":[{"label":"...","title":"...","text":"..."}]}
metrics（1–8 项）：{"type":"metrics","items":[{"label":"...","value":"..."}]}
bars（1–10 项）：{"type":"bars","title":"...","unit":"...","items":[{"label":"...","value":12}]}
comparison（2–3 项）：{"type":"comparison","items":[{"title":"...","text":"...","points":["..."]}]}
palette（1–8 项）：{"type":"palette","items":[{"label":"...","value":"#RRGGBB"}]}
checklist（1–16 项）：{"type":"checklist","title":"...","items":["..."]}`;
