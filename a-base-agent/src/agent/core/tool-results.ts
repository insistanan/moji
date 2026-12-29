import type { ContentBlock, ToolCallBlock } from '#agent/protocol/types.ts';

type SyntheticToolResult = Extract<ContentBlock, { type: 'tool_result' }>;

function syntheticToolErrorResult(call: ToolCallBlock, text: string): SyntheticToolResult {
  return {
    type: 'tool_result',
    toolCallId: call.id,
    toolName: call.name,
    isError: true,
    content: [{ type: 'text', text }],
  };
}

/** 副作用可能已经发生，只能确认结果没有写入历史。 */
export function abandonedToolResult(call: ToolCallBlock): SyntheticToolResult {
  return syntheticToolErrorResult(call, 'Run failed before this tool result was recorded.');
}

/** 工具未执行即被取消时的合成结果，用于闭合已存在的 tool_call，保持历史配对完整。 */
export function cancelledToolResult(call: ToolCallBlock): SyntheticToolResult {
  return syntheticToolErrorResult(call, 'Execution cancelled before tool started.');
}
