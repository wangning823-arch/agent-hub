import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { getDb, getJwtSecret } from '../db';
import { UserContext } from '../types';

const WHITELIST_PATHS = [
  '/',
  '/api/health',
  '/api/permissions',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/refresh',
  '/api/auth/check',
];

const WHITELIST_PREFIXES = [
  '/assets',
  '/uploads',
  '/api/preview',
  '/api/design-systems',
];

function isWhitelisted(path: string): boolean {
  if (WHITELIST_PATHS.includes(path)) return true;
  for (const prefix of WHITELIST_PREFIXES) {
    if (path.startsWith(prefix)) return true;
  }
  return false;
}

function getUserFromDb(userId: string): UserContext | null {
  const db = getDb();
  const result = db.exec(
    `SELECT id, username, role, home_dir FROM users WHERE id = '${userId.replace(/'/g, "''")}' AND is_active = 1`
  );
  if (result.length === 0 || result[0].values.length === 0) return null;
  const row = result[0].values[0];
  return {
    userId: row[0] as string,
    username: row[1] as string,
    role: row[2] as 'admin' | 'user',
    homeDir: row[3] as string,
  };
}

export default function userAuth(req: Request, res: Response, next: NextFunction): any {
  if (isWhitelisted(req.path)) {
    return next();
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    let decoded: { userId: string; username: string; role: string } | null = null;
    try {
      decoded = jwt.verify(token, getJwtSecret()) as { userId: string; username: string; role: string };
    } catch (e) {
      return res.status(401).json({ error: 'Token 已过期或无效' });
    }
    if (!decoded) {
      return res.status(401).json({ error: 'Token 已过期或无效' });
    }

    let user: UserContext | null = null;
    try {
      user = getUserFromDb(decoded.userId);
    } catch (e) {
      // 数据库异常时返回 503 而非 401：401 会让前端把在线用户当成登录失效而登出
      console.error('[认证] 查询用户失败:', (e as Error).message);
      return res.status(503).json({ error: '服务暂时不可用，请稍后重试' });
    }
    if (!user) {
      return res.status(401).json({ error: '用户不存在或已停用' });
    }
    req.user = user;
    return next();
  }

  return res.status(401).json({ error: '未授权' });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): any {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限' });
  }
  next();
}
