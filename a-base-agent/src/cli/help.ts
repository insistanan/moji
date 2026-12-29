/** 帮助和命令提示共用这份清单。 */
export interface CliCommandGroup {
  readonly group: string;
  readonly summary: string;
  /** 该组支持的动作；`['']` 表示组本身即命令（如 health）。 */
  readonly actions: readonly { readonly action: string; readonly summary: string }[];
}

export const CLI_COMMANDS: readonly CliCommandGroup[] = [
  { group: 'help', summary: '打印本命令清单', actions: [{ action: '', summary: '显示帮助' }] },
  { group: 'health', summary: '查询服务与协议状态', actions: [{ action: '', summary: '健康检查' }] },
  {
    group: 'skills',
    summary: '全局技能库',
    actions: [
      { action: 'list', summary: '查询技能' },
      { action: 'get', summary: '读取技能详情（需技能名称）' },
      { action: 'import', summary: '上传技能包' },
      { action: 'update', summary: '修改启用状态或元数据' },
      { action: 'sync', summary: '同步目录' },
      { action: 'analysis', summary: '处理分析批次' },
    ],
  },
  {
    group: 'models',
    summary: '模型目录与协议配置',
    actions: [
      { action: 'list', summary: '列出模型条目与协议配置' },
      { action: 'create', summary: '新建模型条目（需 --body）' },
      { action: 'update', summary: '修改模型条目' },
      { action: 'delete', summary: '删除模型条目' },
      { action: 'protocol-update', summary: '修改协议级配置' },
    ],
  },
  {
    group: 'modes',
    summary: '模式管理（仅 custom 来源可改）',
    actions: [
      { action: 'list', summary: '列出模式' },
      { action: 'get', summary: '查看单个模式' },
      { action: 'create', summary: '新建自定义模式' },
      { action: 'update', summary: '修改自定义模式' },
      { action: 'delete', summary: '删除自定义模式' },
    ],
  },
  { group: 'subagents', summary: '子代理定义', actions: [{ action: 'list', summary: '列出子代理定义' }] },
  {
    group: 'sessions',
    summary: '会话与消息树',
    actions: [
      { action: 'list', summary: '列出会话' },
      { action: 'create', summary: '创建会话' },
      { action: 'update', summary: '修改标题、提示词或审批档位' },
      { action: 'get', summary: '读取会话快照' },
      { action: 'delete', summary: '删除会话' },
    ],
  },
  {
    group: 'runs',
    summary: '运行与审批',
    actions: [
      { action: 'start', summary: '发起运行（须显式选模）' },
      { action: 'get', summary: '读取运行记录' },
      { action: 'wait', summary: '等待运行结束、审批或用户回答' },
      { action: 'answer', summary: '回答问题（--body 包含 questionId 和 answer）' },
      { action: 'abort', summary: '取消运行' },
      { action: 'approve', summary: '提交审批决定' },
    ],
  },
  {
    group: 'events',
    summary: '事件流',
    actions: [
      { action: 'list', summary: '分页查询持久事件' },
      { action: 'follow', summary: '订阅 SSE 帧（NDJSON 输出）' },
    ],
  },
  {
    group: 'traces',
    summary: '轨迹查询',
    actions: [
      { action: 'list', summary: '查询权威轨迹（session_events）' },
      { action: 'jsonl', summary: '读取 JSONL 追踪尾部' },
    ],
  },
];

export function renderCliHelp(): string {
  const lines = ['用法：node src/cli/main.ts <group> [action] [id] [--server URL] [--body JSON|-]', ''];
  for (const { group, summary, actions } of CLI_COMMANDS) {
    lines.push(`${group} — ${summary}`);
    for (const { action, summary: text } of actions) {
      lines.push(action ? `  ${action}: ${text}` : `  (无动作) ${text}`);
    }
  }
  return lines.join('\n');
}
