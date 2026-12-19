import { Request, Response, NextFunction } from 'express';

export default () => {
  return (err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // 完整错误只进日志，避免把 WASM/SQL 等底层异常透传到前端
    console.error('[Express] 未处理错误', err);
    if (res.headersSent) return;
    res.status(500).json({ error: '服务暂时不可用，请稍后重试' });
  };
};
