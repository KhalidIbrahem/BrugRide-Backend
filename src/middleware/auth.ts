import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { pool } from '../db/pool';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ message: 'Missing authorization token' });
    return;
  }

  try {
    const { sub } = verifyToken(header.slice(7));
    const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [sub]);
    if (!rows.length) {
      res.status(401).json({ message: 'User not found' });
      return;
    }
    req.userId = sub;
    next();
  } catch {
    res.status(401).json({ message: 'Invalid or expired token' });
  }
}
