import { prunePage } from '@shared/export/validate.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { reviseOutputSchema, type ApprovedBrief } from '@shared/export/protocol.ts';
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
- {"type":"text","variant":"display|title|lead|body|quote|label|caption|eyebrow|numeral","content":"内容id","size":"sm|md|lg|xl","align":"left|center|right","font":"display|body|hand|mono"} 或直接用 "text" 写原创文案（不能与 content 同时用）
- {"type":"figure","content":"image内容id","frame":"plain|bleed|card|circle|frame","ratio":"auto|1/1|4/3|3/4|16/9|3/2|2/3","caption":"below|over|side|none","size":"sm|md|lg|full"}
- {"type":"shape","shape":"line|arrow|curve|underline|path|rect|ring|dot","from":[x,y],"to":[x,y],"points":[[x,y]...],"bend":-100..100,"radius":1..100,"closed":bool,"fill":bool,"stroke":"ink|accent|accent2|muted|paper","weight":"thin|regular|bold","viewBox":"wide|square|tall"} 坐标范围 0..200
- {"type":"badge","text":"≤8字"}
- {"type":"stat","content":"stat内容id","label":"可选","align":"left|center|right"}
- {"type":"dataview","content":"table内容id","view":"bars|line|points|share|table","y":"列名(可选，默认第2列)","title":"可选","alt":"可选"}
- {"type":"formula","content":"formula内容id","display":bool}
- {"type":"code","content":"code内容id","label":"可选"}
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
- 每个交互必须给出静态等价内容：不依赖交互时，所有关键内容也应在默认状态或静态版中可读。
`;

const DESIGN_RULES = `你是墨叽的作品设计师，负责把一场对话做成一页值得打开、可以离线打开的网页。你不写 HTML/CSS/JS，而是输出一份 PageSpec v1 JSON，由可信编译器渲染。

设计流程（在 JSON 前的 explain 字段里用一句中文交代）：
1. 读者是谁、唯一主张是什么、最强证据是哪条；
2. 贯穿页面的视觉对象是什么（一条线、一个形状、一种对齐）；
3. 读者要完成的动作是什么；
4. 结尾停在哪（一句原话或落款）。

硬性要求：
- 内容优先：先决定画面与阅读路线，再选节点；不要从“几个 section、几张卡片”开始，不做封面/目录/指标卡/总结/行动按钮五件套。
- 不要做成固定模板或 Markdown 换皮。不同读者、不同目的应有不同的首屏、阅读路线与核心动作。
- 内容只能来自给定材料编号（ref）与用户确认的要点。数字、单位、日期、引语必须能在材料中找到；数据图表只能引用 table 内容，不能编造数值；table 与 stat 必须带 ref，数值必须能逐一在该材料中找到；没有图片不要造现场图，用排版、矢量图解与文字表达。
- 引语使用 variant=quote 关联 role=quote 的文字内容，ending.quote 同样只引用原话。role=quote 的 text 必须与材料原文一致（可截取片段，不能改字）；改写用 paraphrase 并标注 ref；分析/推测用 claim/inference 并标明依据或“推测”。
- 原创的标题、过渡句、标签可以直接写在节点的 text 字段（不编造事实）。
- 用原创矢量图元（shape、path、curve、arrow、ring）画图解与示意，不写 SVG 字符串。
- 一篇选一个能反复使用的视觉对象；每幕最多一个主动作；微交互 140–220ms，场景转换 300–550ms；不接管滚动、不强制吸附、不自动播放声音、不做逐字打字机、不让所有模块统一上浮。
- 手机不是桌面缩小版：关键图文在窄屏用 mSpan/mStart/mOrder 重排；触控目标 ≥44px；所有交互可键盘操作；无 JS、少动效、打印时仍能完整阅读（依赖交互显示的内容必须有静态等价呈现，如默认可见或 details 展开）。
- 超限（12 幕、5 层嵌套、400 节点、每幕 1 组滚动编排、10 张图）前应精简结构，不删结论与来源。
- coverage 必须为每个已启用要点列出它出现的场景 id；sources 只能列给定的来源链接编号。
`;

export const DESIGN_SYSTEM =
  DESIGN_RULES +
  '- 只输出一个 JSON 对象，格式：{"explain":"一句设计说明","page":{...PageSpec...}}，不要 Markdown 代码块、注释或额外文字。\n' +
  SCHEMA_GUIDE;
export const REVISION_SYSTEM =
  DESIGN_RULES + '- 仅输出请求中指定的局部修改 JSON，以下 PageSpec 仅用于查阅各字段格式。\n' + SCHEMA_GUIDE;

export function briefForModel(brief: ApprovedBrief) {
  return {
    读者: brief.audience || undefined,
    要回答的问题: brief.question || undefined,
    设计方向: brief.direction,
    用户补充要求: brief.instruction || undefined,
    要点: brief.points.map((point) => ({
      id: point.id,
      title: point.title,
      材料: point.materials.map((item) => ({
        ref: item.ref,
        kind: item.kind,
        role: item.role,
        title: item.title,
        ...(item.text ? { text: item.text } : {}),
        ...(item.width && item.height ? { size: `${item.width}×${item.height}` } : {}),
        ...(item.url ? { url: item.url } : {}),
        ...(item.kind === 'image' ? { assetSource: item.ref } : {}),
      })),
    })),
    注意事项: brief.cautions?.map((item) => ({ kind: item.kind, text: item.text })),
    可用来源链接: brief.publicSources.map((source) => ({ ref: source.ref, title: source.title, url: source.url })),
    可用材料编号: [...new Set(brief.points.flatMap((point) => point.materials.map((item) => item.ref)))],
  };
}

export function designPrompt(brief: ApprovedBrief, cards: TechniqueCard[]) {
  return JSON.stringify({
    任务: '为下面的已确认要点设计一页离线网页，输出完整 PageSpec v1。',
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
    提醒: '可以选择、组合、变体或拒绝这些手法；不要输出手法卡以外的整页模板。每个要点都要在 coverage 中对应到场景。',
  });
}

export function revisePrompt(spec: PageSpec, sceneIds: string[], instruction: string, brief: ApprovedBrief) {
  return JSON.stringify({
    任务: '只重做指定场景，其余场景、文案、数据、图片与视觉参数保持锁定。输出局部修改 JSON。',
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
    约束: '不得引用未列出的材料编号；不得改动未指定场景；引语必须与原文一致；保持覆盖要点；只输出一个 JSON 对象。',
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
