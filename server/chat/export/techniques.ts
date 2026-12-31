// 项目内原创设计手法卡：只记录手法、适用条件与原创小样，不搬运外部设计稿、站点代码、字体和素材。
// 每次设计请求按内容关系与可用素材筛选少量互补手法送入模型；模型可以组合、变体或拒绝。

export type TechniqueCard = {
  id: string;
  name: string;
  /** 适合的内容关系 */
  fits: string[];
  /** 需要的材料 */
  needs: string[];
  /** 视觉重心与构图 */
  composition: string;
  /** 动作触发与结束状态 */
  motion: string;
  /** 手机替代 */
  mobile: string;
  /** 静态与无 JS 读序 */
  staticRead: string;
  /** 禁用场景与反例 */
  avoid: string;
  /** 原始参考链接（只记录参考来源） */
  reference?: string;
  /** 原创小样（可交互） */
  sample: string;
};

export const techniqueCards: TechniqueCard[] = [
  {
    id: 'shared-object',
    name: '共同对象贯穿',
    fits: ['同一概念在多段内容中反复出现', '从问题到方法再到结论的连续关系'],
    needs: ['至少 2 段可引用的原话或观点', '一个能反复使用的视觉对象（线、点、框、色带）'],
    composition: '让同一条线或同一个形状在每一幕承担不同角色：分岔、页边、版面边界；读者始终看见同一个对象在变化。',
    motion: '滚动或选择时只改变该对象的形态或高亮，不做整屏重排；反向滚动可原路恢复。',
    mobile: '对象缩小后仍保留在每一幕的顶部或左侧，文字自然换行；不依赖悬停。',
    staticRead: '无 JS 时对象以最终形态静态呈现，每幕按语义顺序给出完整文字与依据。',
    avoid: '对象与内容没有关系、只是装饰线；每一幕都换一种动画导致读者找不到主线。',
    reference: 'Webflow · Scrollytelling Guide',
    sample: 'line-through-scenes',
  },
  {
    id: 'one-visual-many-claims',
    name: '一图多证',
    fits: ['一张图或一个示意图支撑多个结论', '图解、流程、架构说明'],
    needs: ['1 张已获准的图片或可声明的矢量构图', '2–4 条对应图内不同区域的解释'],
    composition: '固定同一张图作为视觉焦点，旁注或标记按解释推进；图与文字在相同对齐线上对应。',
    motion: '滚动或点击注解时，图的对应区域高亮、标记切换；图本身不重复播放进场。',
    mobile: '图在上、注解紧随其下；编号保持对应，点击编号跳到对应注解，不要求横滑。',
    staticRead: '图给出替代文字，所有注解依次完整列出，编号与图上标记一一对应。',
    avoid: '用无关图库照片凑数；把同一张图裁成多份重复出现却没有新增信息。',
    reference: 'Webflow · Scrollytelling Guide',
    sample: 'one-visual-many-claims',
  },
  {
    id: 'dual-path',
    name: '双路径选择',
    fits: ['两条可选路线、两种思路、两种方案取舍', '分岔与汇合的结构'],
    needs: ['同一问题下的两段经过确认的回答或证据', '一个可切换的锚点'],
    composition: '同一锚点出发分出两条线，读者切换路径时只有对应内容强调，另一条路始终可见。',
    motion: '点击或键盘切换路径，强调状态与连线描边在 140–220ms 内完成；不自动轮播。',
    mobile: '上下排列两条路径，切换只改变强调，不做必须横滑的并排；静态版并排或依次展示。',
    staticRead: '两条路径都完整列出，默认路径以标签说明，读者无需交互也能读到全部内容。',
    avoid: '只有一条材料却硬造第二条；把选择做成装饰性的开关而内容不变。',
    reference: 'Dribbble · Scroll-driven Travel Story Website（仅作构图参考）',
    sample: 'dual-path',
  },
  {
    id: 'caption-sync',
    name: '图注联动',
    fits: ['多张图片与多段文字配对', '过程、地点、光线或时间变化'],
    needs: ['2 张以上已获准图片', '每张图片对应的简短图注或原话'],
    composition: '主图与图注、缩略底片同屏，图注沿边排；读者选一张缩略图，主图与图注同步变化。',
    motion: '切换时只替换主图与图注，使用短淡入或位移；原生滑动浏览，不接管滚动。',
    mobile: '主图在上、横向可滑动缩略图在下，按钮显式存在；图注不压在照片上。',
    staticRead: '所有图片按顺序列出并附完整图注，主图只是其中第一张的放大呈现。',
    avoid: '把所有图片强制裁成相同尺寸；把大段文字直接压在照片上。',
    reference: 'Dribbble · 旅行叙事作品索引（后续人工选样入口）',
    sample: 'caption-sync',
  },
  {
    id: 'two-voices',
    name: '文字双声部',
    fits: ['访谈、对话、观点交锋、引用与解读并置'],
    needs: ['至少 2 段带出处的原话或观点', '可区分的声音（提问/回答、正/反）'],
    composition: '用原话做排版主体，左右声部或窄栏边注形成节奏；留白与字号对比承担主要视觉表达。',
    motion: '点重点词或句子展开上下文或另一声部；展开内容在文档流内出现，不遮挡其他文字。',
    mobile: '两声部上下排列，声部标签保留；展开项紧邻原句，不强制跳转。',
    staticRead: '所有原话与注解按读序完整呈现，展开项默认可见或使用原生 details。',
    avoid: '为了凑图而塞入图库照片；为了动画而拉长页面。',
    reference: 'Webflow · Autopilot 制作拆解（分镜与视觉层参考）',
    sample: 'two-voices',
  },
  {
    id: 'aligned-compare',
    name: '对齐比较',
    fits: ['方案对比、条件取舍、多组指标在同一尺度下比较'],
    needs: ['可引用的表格或结构化数据', '明确的比较维度与单位'],
    composition: '开门见山写出哪个条件会改变选择，以同一尺度横排候选项；切换场景时高亮对应证据，依据始终完整可见。',
    motion: '切换「预算优先／体验优先」等条件只改变高亮与对应说明，不隐藏不利条件。',
    mobile: '同一指标逐项对照，候选项上下堆叠；不缩成不可读的小表格。',
    staticRead: '所有候选项与全部证据一次性列出，单位、口径与来源可见。',
    avoid: '凭空造评分或雷达图；用假计数动画显示中间数字；把相关性写成因果。',
    reference: 'Webflow · Scrollytelling Guide',
    sample: 'aligned-compare',
  },
];

export function cardsFor(material: {
  hasImages: boolean;
  hasData: boolean;
  hasDialogue: boolean;
  hasChoices: boolean;
  textOnly: boolean;
}) {
  const ids = new Set<string>();
  if (material.textOnly || material.hasDialogue) ids.add('two-voices');
  ids.add('shared-object');
  if (material.hasImages) {
    ids.add('one-visual-many-claims');
    ids.add('caption-sync');
  }
  if (material.hasChoices) ids.add('dual-path');
  if (material.hasData) ids.add('aligned-compare');
  return techniqueCards.filter((card) => ids.has(card.id));
}

export function cardCatalog() {
  return techniqueCards.map(({ id, name, fits, needs, avoid }) => ({ id, name, fits, needs, avoid }));
}
