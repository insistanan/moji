/** 宿主工具 SDK，不依赖会话服务或运行循环。 */
export { defineTool, toolResult, type DefineToolOptions, type ToolResultHelpers } from './define-tool.ts';
export { createToolOutputReadTool, type ToolOutputReadOptions } from './tool-output-read.ts';
export { zodOutputSchema } from './output-schema.ts';
export type { ToolContext } from '#agent/protocol/types.ts';
