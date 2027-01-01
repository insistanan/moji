/**
 * 统一错误映射：Zod 校验失败返回 400，AgentServiceError 使用其自带的状态码，未知错误记录日志后返回 500。
 */
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AgentServiceError, ModelSelectionError, ModelConfigError } from '#agent/transport.ts';

/** 仓储或上游异常可能包含凭证。只记录路由模板和错误类型，不记录原始 URL 与异常正文。 */
function logRequestFailure(req: Request, error: unknown, message: string) {
  console.error('[HTTP]', message, req.method, req.route?.path, error instanceof Error ? error.name : typeof error);
}

export function agentErrorHandler(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.destroyed) {
    if (!(error instanceof AgentServiceError && error.code === 'COMPACTION_CANCELLED')) {
      logRequestFailure(req, error, '连接断开后的请求失败');
    }
    return;
  }
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ code: 'INVALID_REQUEST', error: error.message });
    return;
  }
  if (error instanceof AgentServiceError || error instanceof ModelConfigError) {
    res.status(error.status).json({ code: error.code, error: error.message });
    return;
  }
  if (error instanceof ModelSelectionError) {
    res.status(400).json({ code: error.code, error: error.message });
    return;
  }
  const failure = mapRequestBodyError(error);
  if (failure) {
    res.status(failure.status).json({ code: 'INVALID_REQUEST', error: failure.message });
    return;
  }
  logRequestFailure(req, error, '请求失败');
  res.status(500).json({ code: 'INTERNAL_ERROR', error: '服务内部错误，请稍后重试' });
}

/** 只映射请求解析中间件的错误。仓储和上游异常也可能带有 4xx 状态。 */
function mapRequestBodyError(error: unknown) {
  if (!(error instanceof Error) || !('type' in error) || typeof error.type !== 'string') {
    return;
  }
  if (error.type === 'entity.parse.failed') {
    return { status: 400, message: '请求体不是有效 JSON' };
  }
  if (
    /^(?:entity|request|charset|encoding)\./.test(error.type) &&
    'status' in error &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500
  ) {
    const message = error.status === 413 ? '请求体过大，请减小后重试' : '请求格式无效，请检查后重试';
    return { status: error.status, message };
  }
}
