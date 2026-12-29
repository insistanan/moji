/**
 * 运行时韧性护栏桶文件：按职责拆分为 model-retry / abort-signals / tool-output。
 * 本文件保留运行时预算默认值，并聚合 re-export 各子模块以保持兼容。
 */
/** 单个工具执行的默认超时（毫秒）；工具可通过 timeoutMs 单独覆盖。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
/** 单次运行累计 input + output token 的预算上限；0 表示不限制（默认不限制，仍由上下文窗口与自动压缩保护）。 */
export const DEFAULT_MAX_TOTAL_TOKENS = 0;
/** 单次运行的最长时长（毫秒）；0 表示不限制（默认不限制正常对话时长）。 */
export const DEFAULT_MAX_RUN_DURATION_MS = 0;
/** 同一批并发安全工具的默认最大并发数。 */
export const DEFAULT_MAX_CONCURRENT_TOOLS = 4;

export * from './model-retry.ts';
export * from './abort-signals.ts';
export * from './tool-output.ts';
