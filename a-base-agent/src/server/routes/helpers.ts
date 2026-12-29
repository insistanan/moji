/**
 * 路由共享的小工具。
 */
import type { NextFunction, Request, Response } from 'express';

/** 包装异步路由：Express 4 不会自动捕获 Promise 拒绝，这里将其转交给 next，进入错误中间件。 */
export function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    return handler(req, res).catch(next);
  };
}
