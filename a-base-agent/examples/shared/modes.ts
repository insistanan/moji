import type { ModeDefinition } from '#agent/index.ts';

/** 可选参考模式的角色指令，由宿主按需采用。 */
export const STANDARD_MODE_PROMPTS = {
  ask: 'You are in read-only analysis mode. Inspect context and answer clearly without modifying state.',
  plan: 'You are in architecture planning mode. Prioritize read-only inspection and produce structured plans.',
  execute: 'You are in execution mode. Implement requested changes carefully and verify outcomes.',
} as const;

/**
 * 可选参考预设模式（ask / plan / execute），仅供需要开箱即用的外部宿主显式挂载；
 * 内核不强制使用这组名称。
 */
export function createStandardModes(): ModeDefinition[] {
  return [
    {
      id: 'ask',
      name: '问答模式',
      description: '只读分析、问答与探索，不修改状态或文件。',
      rolePrompt: STANDARD_MODE_PROMPTS.ask,
      toolPolicy: { readOnlyOnly: true },
      approvalPolicy: { mode: 'inherit' },
      confirmBeforeSwitch: true,
    },
    {
      id: 'plan',
      name: '计划模式',
      description: '设计架构、调查依赖，安全地制定实施方案。',
      rolePrompt: STANDARD_MODE_PROMPTS.plan,
      toolPolicy: { readOnlyOnly: true },
      approvalPolicy: { mode: 'always_ask' },
      confirmBeforeSwitch: true,
    },
    {
      id: 'execute',
      name: '执行模式',
      description: '允许更新状态和调用写工具，仍须遵守审批限制。',
      rolePrompt: STANDARD_MODE_PROMPTS.execute,
      toolPolicy: {},
      approvalPolicy: { mode: 'inherit' },
      confirmBeforeSwitch: true,
    },
  ];
}
