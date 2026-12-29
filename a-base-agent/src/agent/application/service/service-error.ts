/** 可预期的业务错误：code 为稳定的机器可读标识，status 为 HTTP 状态码（默认 400）。由 agent-routes 的错误处理映射为响应。 */
export class AgentServiceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'AgentServiceError';
  }
}
