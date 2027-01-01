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

/** 模型选择失败由调用方转换为其传输协议的错误。 */
export class ModelSelectionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ModelSelectionError';
  }
}

export class ModelConfigError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'ModelConfigError';
  }
}

/** 仅图片源错误可在历史回放中标识为缺图。存储、依赖和编码故障仍应中断请求。 */
export class ImageSourceError extends Error {}
