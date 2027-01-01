import { mermaidTypeList } from '@shared/export/mermaid.ts';

// 对话正文与整理稿共用的图文约定，跟随阅读端实际支持的渲染能力。
export const visualGuide = `能图则图：流程、结构、关系、状态用 \`\`\`mermaid 代码块（${mermaidTypeList}）或 view 代码块；公式用 $...$、$$...$$ 或 math 代码块；数据用列名清楚、单位一致的 Markdown 表格；短列表写成“标签：内容”的 Markdown 列表。表格与列表在条件满足时会自动转成图表；需要指定图表类型或版式时用 view 代码块，时间顺序用 timeline、关键指标用 metrics（可写 limit、unit、direction、note 表示阈值边界）、同单位数值比较用 bars、2–3 个方案取舍用 comparison、知识树用 tree、分支流程用 workflow（带步骤 steps 时可逐步定位）、事实与例外用 facts、色板用 palette、清单用 checklist。待办写成 - [ ]，色板写成“名称 | 色值”两列表格（#RRGGBB）。
每个 view 代码块写一个 JSON 对象：
timeline（1–8 项）：{"type":"timeline","items":[{"label":"...","title":"...","text":"..."}]}
metrics（1–8 项）：{"type":"metrics","items":[{"label":"...","value":"60 ms","note":"..."}]}；阈值指标写 {"label":"...","value":"60 ms","limit":50,"unit":"ms","direction":"atMost","note":"..."}，direction 为 atLeast（不低于）或 atMost（不高于）
bars（1–10 项）：{"type":"bars","title":"...","unit":"...","items":[{"label":"...","value":12}]}
comparison（2–3 项）：{"type":"comparison","items":[{"title":"...","text":"...","points":["..."]}]}
tree（1–24 节点、单根无环、最多 8 层）：{"type":"tree","title":"...","nodes":[{"id":"root","label":"...","role":"..."},{"id":"left","label":"...","parent":"root","note":"..."}]}
workflow（1–24 节点、显式有向边、步骤最多 12）：{"type":"workflow","title":"...","nodes":[{"id":"a","label":"...","role":"..."}],"edges":[{"from":"a","to":"b","label":"成功"}],"steps":[{"title":"...","text":"...","target":{"type":"node","id":"b"}}]}；步骤 target 也可为 {"type":"path","nodes":["a","b"]}，路径每段都必须有已声明边且不重复经过节点
facts（1–12 项）：{"type":"facts","title":"...","items":[{"kind":"fact|exception|next","label":"...","text":"..."}]}
字段上限：节点 id 小写字母开头，仅小写字母、数字、-、_，最长 24；节点 label ≤60、role ≤24、note ≤240；边 label ≤40；步骤 title ≤80、text ≤400
palette（1–8 项）：{"type":"palette","items":[{"label":"...","value":"#RRGGBB"}]}
checklist（1–16 项）：{"type":"checklist","title":"...","items":["..."]}`;
