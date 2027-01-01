import { mermaidTypeList } from '@shared/export/mermaid.ts';
import { prunePage } from '@shared/export/validate.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { modeOf, reviseOutputSchema, type ApprovedBrief, type ExportMode } from '@shared/export/protocol.ts';
import { describeResource, resourceFromMarkdown } from '@shared/visual/resource.ts';
import type { TechniqueCard } from './techniques.ts';

// 独立设计请求：模型先交代读者、主张、证据、视觉对象、动作与结尾，再输出完整 PageSpec。
// 不附带任何通用工具，不复用 titleMaterial() 的采样结果。

export const SCHEMA_GUIDE = `PageSpec v1（严格 JSON，未知字段会被拒绝）：
{
 "version":1,
 "title":"不超过60字",
 "summary":"可选，不超过200字",
 "lang":"zh-CN",
 "art":{
   "palette":{"paper":"#RRGGBB","ink":"#RRGGBB","accent":"#RRGGBB","accent2":"#RRGGBB","muted":"#RRGGBB","surface":"#RRGGBB"},
   "display":"serif|sans|hand|mono","body":"serif|sans",
   "scale":"quiet|balanced|dramatic|poster","space":"airy|normal|dense",
   "radius":"sharp|soft|round","texture":"none|paper|grid|dots|wash","stroke":"thin|regular|bold"},
 "content":[
   {"id":"短id(小写字母开头)","kind":"text","role":"quote|paraphrase|claim|title|transition|note|inference","text":"≤2000字","ref":"材料编号(可选)","source":"出处(可选)"},
   {"id":"...","kind":"table","headers":["列1","列2"],"rows":[["a","1"]],"caption":"可选","unit":"可选","source":"可选","ref":"文字材料编号"},
   {"id":"...","kind":"formula","tex":"LaTeX","ref":"可选"},
   {"id":"...","kind":"code","language":"ts","code":"...","ref":"可选"},
   {"id":"...","kind":"mermaid","code":"flowchart LR\\n  A[输入] --> B[输出]","alt":"图表说明(≤160字)","caption":"可选","ref":"可选"},
   {"id":"...","kind":"image","asset":"资源id","alt":"替代文字","caption":"可选","ref":"可选"},
   {"id":"...","kind":"stat","value":"42","unit":"%","label":"说明","ref":"文字材料编号"}],
 "assets":[{"id":"资源id","source":"图片材料编号","alt":"替代文字","focus":[50,50]可选,"crop":[x%,y%,w%,h%]可选}],
 "scenes":[{"id":"场景id","name":"≤24字","intent":"可选","background":"paper|surface|ink|accent|wash","pad":"none|sm|md|lg","height":"auto|screen|tall",
   "motion":{"enter":"none|rise|fade|scale|wipe","delayMs":0,"durationMs":500}可选,
   "layout": 节点}],
 "interactions":[...可选],
 "coverage":[{"point":"要点id","scenes":["场景id"]}],
 "sources":["来源链接材料编号"],
 "ending":{"quote":"内容id","signature":"落款","note":"可选"},
 "motion":"full|subtle"
}

节点（都可带公共字段：id、span(1-12)、start(1-12)、row(1-8)、rowSpan(1-6)、mSpan(1-4)、mStart(1-4)、mOrder(-20..40)、tone=ink|accent|accent2|muted|paper）：
容器：
- {"type":"grid","columns":12,"rows":可选,"gap":"none|sm|md|lg","align":"start|center|end|stretch","items":[...]} 子项用 start/span/row/rowSpan 定位
- {"type":"stack","direction":"row|column","gap":...,"align":...,"justify":"start|center|end|between","wrap":bool,"items":[...]}
- {"type":"split","ratio":"even|left|right","gap":...,"collapse":"stack|keep","reverseMobile":bool,"first":节点,"second":节点}
- {"type":"layers","ratio":"auto|wide|tall|square","items":[{"node":节点,"layer":"base|over","x":-20..80,"y":-20..80,"width":10..100,"align":"left|center|right"}]}
- {"type":"sticky","visual":节点,"steps":[节点...最多8],"side":"left|right","length":"short|medium|long","mobileSticky":bool}
- {"type":"rail","label":"可选","items":[节点...]}
- {"type":"details","summary":"展开标题","open":bool,"content":节点}
叶子：
- {"type":"text","variant":"display|title|lead|body|quote|label|caption|eyebrow|numeral","content":"内容id","size":"sm|md|lg|xl","align":"left|center|right","font":"display|body|hand|mono"} 或直接用 "text" 写原创文案（与 content 二选一）
- {"type":"figure","content":"image内容id","frame":"plain|bleed|card|circle|frame","ratio":"auto|1/1|4/3|3/4|16/9|3/2|2/3","caption":"below|over|side|none","size":"sm|md|lg|full"}
- {"type":"shape","shape":"line|arrow|curve|underline|path|rect|ring|dot","from":[x,y],"to":[x,y],"points":[[x,y]...],"bend":-100..100,"radius":1..100,"closed":bool,"fill":bool,"stroke":"ink|accent|accent2|muted|paper","weight":"thin|regular|bold","viewBox":"wide|square|tall"} 坐标范围 0..200
- {"type":"badge","text":"≤8字"}
- {"type":"stat","content":"stat内容id","label":"可选","align":"left|center|right"}
- {"type":"dataview","content":"table内容id","view":"bars|line|points|share|table","y":"列名(可选，默认第2列)","title":"可选","alt":"可选"}
- {"type":"formula","content":"formula内容id","display":bool}
- {"type":"code","content":"code内容id","label":"可选"}
- {"type":"diagram","content":"mermaid内容id","size":"sm|md|lg|full"}
- {"type":"visual","id":"资源展示id","ref":"已确认材料编号","view":"该材料 resource.views 中的合法视图(可选，默认首选)","column":"列名(可选，仅 view=matrix 时突出该列)","title":"可选","caption":"可选","size":"md|lg|full"} 直接展示已确认材料里的完整表格或 view 图表；不在 content 中复制或改写这些数据
- {"type":"list","variant":"plain|lined|numbered","items":[{"text":"≤400字","ref":"材料编号(可选)","content":"内容id(可选)"}]}
- {"type":"sources","items":["来源链接材料编号"],"label":"可选"}
- {"type":"spacer","size":"sm|md|lg|xl"}
- {"type":"control","interaction":"交互id","variant":"pills|tabs|cards|segments|links|range"} 为 choice/range/toggle 提供可操作控件

交互：
- {"id":"x1","kind":"choice","label":"控件标题","options":[{"value":"a","label":"选项A","hint":"可选"},{"value":"b","label":"选项B"}],"default":"a","bindings":[...]}
- {"id":"x2","kind":"range","label":"...","min":0,"max":100,"step":1,"default":50,"unit":"可选","bindings":[...]}
- {"id":"x3","kind":"toggle","label":"...","onLabel":"可选","offLabel":"可选","default":false,"bindings":[...]}
- {"id":"x4","kind":"hover","target":"节点id","bindings":[...]}（鼠标悬停/键盘聚焦时）
- {"id":"x5","kind":"scroll","target":"节点id(同场景的 sticky 节点)","steps":[{"at":0,"value":"s1"},{"at":0.5,"value":"s2"}],"bindings":[...]}
绑定 binding：{"target":"节点id","when":{"interaction":"交互id","is":"选项值|布尔|步进value","min":数值,"max":数值},"apply":{"opacity":0..1,"x":-100..100,"y":-100..100,"scale":0.5..1.5,"rotate":-30..30,"draw":0..1,"show":bool,"emphasis":bool,"dim":bool,"tone":"..."}}
- choice/toggle 用 when.is 匹配；range 用 when.min / when.max；hover 用 when.is=true（悬停时）或 false（离开时）；scroll 用 when.is 匹配 step.value。
- apply 中 show 只能单独使用；draw 让线条/图形描边按进度画出；emphasis 高亮，dim 淡化；opacity 控制显隐。
- 每个交互给出静态等价内容：默认状态或静态版中就能读到全部关键内容。
`;

export const EXPLAINER_RULES = `你是墨叽的知识讲解编辑。把已确认的材料做成能离线阅读的讲解页，用 PageSpec v1 JSON 交稿，由可信编译器渲染为 HTML/CSS/JS。

讲解结构：
- 首屏先给答案：第一个场景必须有默认可见的 text 节点，variant=lead，直接写 text 和 role 或引用带 role 的正文 content。role 取 claim、inference 或 paraphrase。用这一段给出独立结论与适用条件，不重复页面或场景标题，不藏在折叠区；后续每个场景回答读者的一个问题，结论在段首，证据紧跟其后。
- 讲解围绕材料里的真实关系：比较矩阵讲清维度差异，流程讲清动作、判断与结果，时间线只在有明确时刻或顺序时使用，阈值指标写清当前值、界限、单位与含义，事实/例外/下一步按依据列出。没有依据不补结论、不造边、不造数据。
- 有完整可用资源（材料里带 resource）时必须用 visual 节点引用对应 ref，直接展示原表/图并选择 resource.views 中的合法 view；不要另抄一份表或节点。比较矩阵用 view=matrix，可用 column 突出一个维度；流程用 view=workflow，仅在 views 含 steps 时可选步骤视图；知识树用 view=tree 或 outline；原表用 view=table。一图多步可把 visual 放在 sticky.visual 中，steps 写对应短说明，或放在 split/grid 中。
- 少而准：少量内容只给一两个区域，不填充固定模块，不强制落款、引语或下一步。例外和限制紧挨相关结论。
- 图、表、步骤在无 JS、少动效、窄屏和打印时仍能完整读到；步骤与焦点只做增强，不把关键信息只放在弹层或某次点击后。
- 仅普通文本材料可重组为 table、stat 或 mermaid；已有 resource 的材料须用 visual，不得另造表格、指标或图。
- 保持来源：table/stat 带 ref 并与原文数值一致；引语逐字一致，改写用 paraphrase；推断标明依据或“推测”。coverage 覆盖全部已启用要点；sources 只用给定链接编号。
- 规模：全页不超过 12 幕、5 层嵌套、400 节点、每幕最多 1 组 sticky 或滚动编排、10 张图。art、手机与可读性、交互 schema 仍须满足下方 PageSpec 协议。
`;

const DESIGN_RULES = `你是墨叽的作品设计师，把一场对话做成一页值得打开、可离线打开的网页。你输出 PageSpec v1 JSON，由可信编译器渲染为 HTML/CSS/JS。

设计流程（写进 explain，一句中文）：
1. 读者是谁、唯一主张是什么、最强证据是哪条；
2. 贯穿页面的视觉对象是什么（一条线、一个形状、一种对齐）；
3. 读者要完成的动作是什么；
4. 结尾停在哪（一句原话或落款）。

设计要求：
- 内容优先：先定画面与阅读路线，再选节点；按读者与目的设计首屏、路线和核心动作，让版式专属于这份内容。
- 图文并茂、能图则图：完整资源用 visual 节点引用材料编号并选择合法 view，不重抄原数据；仅普通文本材料可重组为 table、stat 或 mermaid。流程、结构、关系、状态还可用 diagram（Mermaid）；数据用带 ref 的 table 配 dataview，或用带 ref 的 stat；时间线用 sticky、rail 或编号 list；对比用 dataview、table 或并列卡片；示意图用 shape 图元。图说清关系，正文补充含义、依据与取舍。
- 事实与出处：内容来自给定材料编号（ref）与已确认要点；数字、单位、日期、引语逐项对应材料。table 与 stat 带 ref，dataview 引用带 ref 的 table。引语用 variant=quote 关联 role=quote 原文，可截取片段并逐字一致；改写用 paraphrase 标 ref；分析或推测用 claim/inference 标明依据或“推测”。标题、过渡句、标签可原创，直接写进节点 text；图片用材料资源，无图时用排版、矢量图元与文字。
- Mermaid：diagram 引用 kind=mermaid 内容，类型用 ${mermaidTypeList}；源码≤12000 字符、180 行，节点写短标签；alt 必填写明结论，caption 可选；源码只写 Mermaid 语法与纯文本。
- dataview：引用带 ref 的 table；view 取 bars|line|points|share|table。bars/share/line/points 的数值列（默认第 2 列，可用 y 指定）每格可解析为数字且单位一致；line/points 首列为日期或数值，line 至少 2 行且严格递增；share 各项非负且合计大于 0；数据不满足这些条件时用 view=table。
- 矢量与动效：矢量示意图用原创 shape、path、curve、arrow、ring 图元描述，SVG 由编译器生成。全篇一个贯穿视觉对象，每幕一个主动作；微交互 140–220ms，场景切换 300–550ms；保持浏览器原生滚动，用位置绑定驱动强调与展开；动效只作用于当前焦点，文字直接呈现。
- 手机与可读性：窄屏用 mSpan/mStart/mOrder 重排关键图文；触控目标 ≥44px；交互支持键盘；无 JS、少动效和打印时仍完整可读，交互内容在默认状态或 details 中给出静态等价呈现。
- 规模：全页不超过 12 幕、5 层嵌套、400 节点、每幕 1 组滚动编排、10 张图；接近上限时精简结构，保留结论与来源。
- 覆盖与来源：coverage 为每个已启用要点列出场景 id；sources 使用给定的来源链接编号。
`;

export function designSystem(mode: ExportMode = 'story') {
  const rules = mode === 'explainer' ? EXPLAINER_RULES : DESIGN_RULES;
  return rules + SCHEMA_GUIDE + '- 只输出一个纯 JSON 对象：{"explain":"一句设计说明","page":{...PageSpec...}}，无注释。\n';
}
export function revisionSystem(mode: ExportMode = 'story') {
  const rules = mode === 'explainer' ? EXPLAINER_RULES : DESIGN_RULES;
  return rules + SCHEMA_GUIDE + '- 按请求修改指定场景，只输出局部修改 JSON，字段格式见上方 PageSpec。\n';
}

export function briefForModel(brief: ApprovedBrief) {
  return {
    读者: brief.audience || undefined,
    要回答的问题: brief.question || undefined,
    设计方向: brief.direction,
    创作模式: modeOf(brief) === 'explainer' ? '知识讲解' : '自由设计',
    用户补充要求: brief.instruction || undefined,
    要点: brief.points.map((point) => ({
      id: point.id,
      title: point.title,
      材料: point.materials.map((item) => {
        const resource = item.text ? resourceFromMarkdown(item.text) : undefined;
        return {
          ref: item.ref,
          kind: item.kind,
          role: item.role,
          title: item.title,
          ...(item.text ? { text: item.text } : {}),
          ...(resource?.views.length ? { resource: describeResource(resource) } : {}),
          ...(item.width && item.height ? { size: `${item.width}×${item.height}` } : {}),
          ...(item.url ? { url: item.url } : {}),
          ...(item.kind === 'image' ? { assetSource: item.ref } : {}),
        };
      }),
    })),
    注意事项: brief.cautions?.map((item) => ({ kind: item.kind, text: item.text })),
    可用来源链接: brief.publicSources.map((source) => ({ ref: source.ref, title: source.title, url: source.url })),
    可用材料编号: [...new Set(brief.points.flatMap((point) => point.materials.map((item) => item.ref)))],
  };
}

export function designPrompt(brief: ApprovedBrief, cards: TechniqueCard[]) {
  const explainer = modeOf(brief) === 'explainer';
  return JSON.stringify({
    任务: explainer
      ? '把下面的已确认要点做成离线知识讲解页，输出完整 PageSpec v1；结论先行，完整资源用 visual 节点引用。'
      : '为下面的已确认要点设计一页离线网页，输出完整 PageSpec v1。',
    材料: briefForModel(brief),
    可用手法卡: cards.map((card) => ({
      id: card.id,
      name: card.name,
      适合: card.fits,
      构图: card.composition,
      动作: card.motion,
      手机: card.mobile,
      静态: card.staticRead,
      避免: card.avoid,
    })),
    提醒: explainer
      ? '首屏直接给结论与适用条件；每个场景回答一个问题；有 resource 的材料用 visual 节点引用，view 只能取 resource.views 中的值，比较矩阵按 column 突出维度。手法卡可以跳过，不要为了版式牺牲完整阅读。每个要点都在 coverage 中对应到场景。'
      : '手法卡可以选用、组合、变体或跳过，版式按内容原创。每个要点都在 coverage 中对应到场景。交稿前核对：适合图形化的内容已优先用 visual、diagram、dataview、stat 或对应版式表达，图与正文分工清楚；visual 只能引用带 resource 的已确认材料和合法 view。',
  });
}

export function revisePrompt(spec: PageSpec, sceneIds: string[], instruction: string, brief: ApprovedBrief) {
  const explainer = modeOf(brief) === 'explainer';
  return JSON.stringify({
    任务: '重做指定场景，其余场景、文案、数据、图片与视觉参数保持原样；输出局部修改 JSON。',
    要修改的场景: sceneIds,
    修改要求: instruction,
    当前场景: prunePage({
      ...spec,
      scenes: spec.scenes.filter((scene) => sceneIds.includes(scene.id)),
      ending: undefined,
    }),
    原覆盖表: spec.coverage,
    锁定场景: spec.scenes.filter((scene) => !sceneIds.includes(scene.id)).map((scene) => scene.id),
    已确认材料: briefForModel(brief),
    输出格式: {
      scenes: ['替换场景的完整对象（id 与要修改的场景一致）'],
      content: ['可选：新增或覆盖的内容条目（同 id 覆盖）'],
      assets: ['可选：新增或覆盖的资源（同 id 覆盖，source 必须是已获准的图片材料编号）'],
      interactions: ['可选：新增或覆盖的交互（同 id 覆盖）'],
      coverage: ['可选：更新后的要点覆盖表（覆盖全部已启用要点）'],
      explain: '一句中文说明改了什么',
    },
    约束: `${explainer ? '保持知识讲解结构：首屏保留可见的 lead 结论与适用条件；' : ''}材料编号取自已确认材料；引语保持原文；visual 只能引用带 resource 的材料与合法 view/column，不重抄数据；修改范围限指定场景；更新后覆盖全部要点；输出一个 JSON 对象。`,
  });
}

export function parseModelJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error('模型没有返回有效的 JSON。');
}

export function extractDesign(raw: unknown): { page: unknown; explain?: string } {
  if (!raw || typeof raw !== 'object') throw new Error('设计结果为空。');
  const record = raw as Record<string, unknown>;
  if ('page' in record) {
    const explain = typeof record.explain === 'string' ? record.explain.slice(0, 400) : undefined;
    return { page: record.page, explain };
  }
  return { page: raw };
}

// 局部修改合并：只替换指定场景；新增内容/资源/交互按 id 覆盖或追加；锁定部分原样保留。
export function mergeRevision(spec: PageSpec, sceneIds: string[], raw: unknown): PageSpec {
  const parsed = reviseOutputSchema.safeParse(raw);
  if (!parsed.success) throw new Error('局部修改格式无效：' + parsed.error.issues[0].message);
  const record = parsed.data;
  const next = structuredClone(spec);
  const replacing = new Set(sceneIds);
  const mergeList = <T extends { id: string }>(current: T[], incoming: T[] = []) => {
    const byId = new Map(current.map((item) => [item.id, item]));
    if (new Set(incoming.map((item) => item.id)).size !== incoming.length) throw new Error('局部修改包含重复编号。');
    for (const item of incoming) byId.set(item.id, item);
    return [...byId.values()];
  };
  if (record.scenes?.some((scene) => !replacing.has(scene.id))) throw new Error('局部修改试图改动未指定的场景。');
  next.scenes = mergeList(next.scenes, record.scenes);
  next.content = mergeList(next.content, record.content);
  next.assets = mergeList(next.assets, record.assets);
  next.interactions = mergeList(next.interactions ?? [], record.interactions);
  if (record.coverage) {
    next.coverage = record.coverage;
    const fixed = (page: PageSpec) =>
      page.coverage
        .flatMap((entry) =>
          entry.scenes.filter((scene) => !replacing.has(scene)).map((scene) => entry.point + ':' + scene)
        )
        .sort();
    if (JSON.stringify(fixed(next)) !== JSON.stringify(fixed(spec)))
      throw new Error('局部修改不能改变锁定场景的要点覆盖。');
  }
  const result = prunePage(next);
  if (JSON.stringify(result) === JSON.stringify(prunePage(spec))) throw new Error('模型没有返回有效修改。');
  return result;
}
