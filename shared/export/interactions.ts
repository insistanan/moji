import { storyLimits, type Binding, type PageSpec, type StoryNode } from './page.ts';
import type { ValidationIssue } from './validate.ts';
import { walkNodes } from './nodes.ts';

export function interactionIssues(page: PageSpec, nodeById: Map<string, StoryNode>) {
  const issues: ValidationIssue[] = [];
  const nodeIds = new Set(nodeById.keys());
  const bindings = (page.interactions ?? []).flatMap((rule) => rule.bindings);
  if (bindings.length > storyLimits.bindings)
    issues.push({ code: 'BINDING_BUDGET', message: '交互动作超过页面上限。' });
  for (const rule of page.interactions ?? []) {
    if (!rule.bindings.length || rule.bindings.some((binding) => !Object.keys(binding.apply).length)) {
      issues.push({ code: 'EMPTY_ACTION', message: '交互 ' + rule.id + ' 缺少有效动作。' });
    }
    if (rule.kind === 'scroll' && nodeById.get(rule.target)?.type !== 'sticky') {
      issues.push({ code: 'SCROLL_TARGET', message: '滚动交互需要绑定固定视觉区。' });
    }
  }
  // 交互与绑定
  for (const interaction of page.interactions ?? []) {
    const refsInteraction = (binding: Binding) => {
      const cond = binding.when;
      if (!cond) return false;
      if (cond.interaction !== interaction.id) {
        issues.push({
          code: 'BINDING_SCOPE',
          message: `交互 ${interaction.id} 的绑定引用了其他交互 ${cond.interaction}`,
        });
        return false;
      }
      return true;
    };
    for (const binding of interaction.bindings) {
      if (!nodeIds.has(binding.target)) {
        issues.push({ code: 'BINDING_TARGET', message: `交互 ${interaction.id} 的绑定目标 ${binding.target} 不存在` });
      }
      const ok = refsInteraction(binding);
      if (interaction.kind === 'choice' || interaction.kind === 'range' || interaction.kind === 'toggle') {
        if (!ok) {
          issues.push({ code: 'BINDING_CONDITION', message: `交互 ${interaction.id} 的绑定需要 when 条件` });
        } else {
          const cond = binding.when!;
          if (interaction.kind === 'choice') {
            if (typeof cond.is !== 'string' || !interaction.options.some((option) => option.value === cond.is)) {
              issues.push({ code: 'BINDING_OPTION', message: `交互 ${interaction.id} 的绑定条件 is 不是有效选项` });
            }
          }
          if (interaction.kind === 'toggle') {
            if (typeof cond.is !== 'boolean') {
              issues.push({ code: 'BINDING_OPTION', message: `开关交互 ${interaction.id} 的绑定条件 is 需要为布尔值` });
            }
          }
          if (interaction.kind === 'range') {
            if (cond.is !== undefined) {
              issues.push({ code: 'BINDING_OPTION', message: `滑块交互 ${interaction.id} 的绑定条件应使用 min/max` });
            }
            if (cond.min === undefined && cond.max === undefined) {
              issues.push({ code: 'BINDING_OPTION', message: `滑块交互 ${interaction.id} 的绑定需要 min 或 max` });
            }
          }
        }
      }
      if (
        interaction.kind === 'hover' &&
        (!binding.when || binding.when.interaction !== interaction.id || typeof binding.when.is !== 'boolean')
      ) {
        issues.push({
          code: 'BINDING_CONDITION',
          message: `悬停交互 ${interaction.id} 的绑定需要 when.is（true 为悬停时，false 为离开时）`,
        });
      }
      if (interaction.kind === 'scroll') {
        if (binding.when?.is === undefined || !interaction.steps.some((step) => step.value === binding.when?.is)) {
          issues.push({
            code: 'BINDING_CONDITION',
            message: `滚动交互 ${interaction.id} 的绑定条件 is 需对应 steps 的 value`,
          });
        }
      }
    }
    if (interaction.kind === 'choice') {
      if (!interaction.options.some((option) => option.value === interaction.default)) {
        issues.push({ code: 'INTERACTION_DEFAULT', message: `选择交互 ${interaction.id} 的默认值不在选项中` });
      }
    }
    if (interaction.kind === 'range') {
      if (
        !(interaction.min < interaction.max) ||
        interaction.step <= 0 ||
        interaction.default < interaction.min ||
        interaction.default > interaction.max
      ) {
        issues.push({ code: 'INTERACTION_RANGE', message: `滑块交互 ${interaction.id} 的范围或默认值无效` });
      }
    }
    if (interaction.kind === 'hover' && !nodeIds.has(interaction.target)) {
      issues.push({
        code: 'INTERACTION_TARGET',
        message: `悬停交互 ${interaction.id} 的目标 ${interaction.target} 不存在`,
      });
    }
    if (interaction.kind === 'scroll') {
      if (!nodeIds.has(interaction.target)) {
        issues.push({
          code: 'INTERACTION_TARGET',
          message: `滚动交互 ${interaction.id} 的目标 ${interaction.target} 不存在`,
        });
      }
      const ats = interaction.steps.map((step) => step.at);
      if (ats.some((at, i) => i && at <= ats[i - 1])) {
        issues.push({ code: 'INTERACTION_STEPS', message: `滚动交互 ${interaction.id} 的步进点需要递增` });
      }
    }
  }
  const sceneScrolls = new Map<string, number>();
  for (const scene of page.scenes) {
    walkNodes(scene.layout, ({ node }) => {
      if (node.type === 'sticky') sceneScrolls.set(scene.id, (sceneScrolls.get(scene.id) ?? 0) + 1);
    });
  }
  for (const [sceneId, count] of sceneScrolls) {
    if (count > 1) issues.push({ code: 'SCROLL_BUDGET', message: '每幕最多 1 组连续滚动编排', sceneId });
  }
  if (page.interactions) {
    for (const interaction of page.interactions) {
      if (interaction.kind !== 'scroll') continue;
      const owning = page.scenes.find((scene) => {
        let found = false;
        walkNodes(scene.layout, ({ node }) => {
          if (node.id === interaction.target) found = true;
        });
        return found;
      });
      // 滚动交互直接绑定同场景的 sticky 节点时属于同一组连续滚动编排，不算超限。
      let sameGroup = false;
      if (owning) {
        walkNodes(owning.layout, ({ node }) => {
          if (node.type === 'sticky' && node.id === interaction.target) sameGroup = true;
        });
      }
      if (owning && sceneScrolls.get(owning.id) && !sameGroup) {
        issues.push({
          code: 'SCROLL_BUDGET',
          message: `场景「${owning.name}」同时使用了滚动交互与固定视觉编排`,
          sceneId: owning.id,
        });
      }
    }
  }
  // 滚动交互的 target 必须在某场景中，否则已在上文报错
  if (page.interactions) {
    let unused = 0;
    for (const interaction of page.interactions) {
      if (interaction.kind === 'scroll' || interaction.kind === 'hover') continue;
      let used = false;
      for (const scene of page.scenes) {
        walkNodes(scene.layout, ({ node }) => {
          if (node.type === 'control' && node.interaction === interaction.id) used = true;
        });
      }
      if (!used) unused++;
    }
    if (unused) {
      issues.push({ code: 'INTERACTION_UNUSED', message: `有 ${unused} 个交互缺少对应的 control 控件，读者无法操作` });
    }
  }

  return issues;
}
