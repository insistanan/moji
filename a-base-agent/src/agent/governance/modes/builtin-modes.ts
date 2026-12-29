import type { ModeDefinition } from '#agent/protocol/types.ts';
import {
  ASK_ROLE_PROMPT,
  CODE_ROLE_PROMPT,
  DEBUG_ROLE_PROMPT,
  PLAN_ROLE_PROMPT,
} from '#agent/prompts/governance/builtin-modes.ts';

/** 通用服务的预置工作方式；工具仍由宿主注册，模式不绑定具体模型。 */
export function createBuiltinModes(): ModeDefinition[] {
  return [
    {
      id: 'ask',
      name: '问答模式',
      description: '阅读、解释和查询',
      rolePrompt: ASK_ROLE_PROMPT,
      toolPolicy: { readOnlyOnly: true },
    },
    {
      id: 'code',
      name: '编码模式',
      description: '执行宿主授权的修改任务',
      rolePrompt: CODE_ROLE_PROMPT,
    },
    {
      id: 'debug',
      name: '审查模式',
      description: '分析与定位问题',
      rolePrompt: DEBUG_ROLE_PROMPT,
      toolPolicy: { readOnlyOnly: true },
    },
    {
      id: 'plan',
      name: '计划模式',
      description: '分析需求并制定方案',
      rolePrompt: PLAN_ROLE_PROMPT,
      toolPolicy: { readOnlyOnly: true },
    },
  ];
}
