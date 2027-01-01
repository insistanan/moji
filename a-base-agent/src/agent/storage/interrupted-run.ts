import type { AgentError, ContentBlock, InternalMessage } from '#agent/protocol/types.ts';

/** 退避期间的叶子可能是失败草稿。只有实际登记过的工具才需要从该草稿恢复。 */
function interruptedToolCalls(leaf: InternalMessage | null, intents: ReadonlyMap<string, unknown>) {
  if (leaf?.role !== 'assistant') {
    return [];
  }
  const calls = leaf.content.filter((block) => block.type === 'tool_call');
  return leaf.modelOutcome === 'failed' ? calls.filter((call) => intents.has(call.id)) : calls;
}

type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>;

interface InterruptedIntent {
  toolName: string;
  readOnly: boolean;
  inFlight: boolean;
}

/**
 * 从各后端读取的中断事实统一生成修复工具结果与运行错误。
 * 旧库缺少可靠执行日志时，未确认未开始的调用也按写副作用未知保守处理。
 */
export function classifyInterruptedRun(
  leaf: InternalMessage | null,
  intents: ReadonlyMap<string, InterruptedIntent>,
  options: { reliableJournal: boolean }
): { content: ToolResultBlock[]; error: AgentError } {
  const interruptedWriteTools = new Set<string>();
  const content = interruptedToolCalls(leaf, intents).map(
    ({ id: toolCallId, name: calledToolName }): ToolResultBlock => {
      const intent = intents.get(toolCallId);
      const name = intent?.toolName ?? calledToolName;
      const [recoveryKind, text] =
        intent?.inFlight && intent.readOnly
          ? (['read_only_interrupted', `只读工具 ${name} 因进程中断未完成，可重新查询。`] as const)
          : intent?.inFlight || !options.reliableJournal
            ? ([
                'write_side_effect_unknown',
                `写工具 ${name} 的外部副作用可能已经发生。请勿盲目重试，先核实外部状态。`,
              ] as const)
            : (['not_started', `工具 ${name} 在进程中断前尚未执行，可重新发起。`] as const);
      if (recoveryKind === 'write_side_effect_unknown') {
        interruptedWriteTools.add(name);
      }
      return {
        type: 'tool_result',
        toolCallId,
        toolName: calledToolName,
        isError: true,
        recoveryKind,
        content: [{ type: 'text', text }],
      };
    }
  );
  const writes = [...interruptedWriteTools];
  const error: AgentError = {
    code: 'RUN_INTERRUPTED',
    message: writes.length
      ? '运行因进程退出而中断，写操作可能已生效；请先核实外部状态。'
      : '进程退出时运行尚未收尾，已中断',
    retryable: writes.length === 0,
    ...(writes.length ? { interruptedWriteTools: writes } : {}),
  };
  return { content, error };
}
