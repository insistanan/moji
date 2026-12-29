/** 携带稳定错误码的运行失败。run() 的 catch 会将其转换为 AgentError；其他异常统一映射为 RUN_FAILED。 */
export class RuntimeFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly canFallback = false,
    readonly canRecoverContext = false,
    readonly reason?: string
  ) {
    super(message);
  }
}
