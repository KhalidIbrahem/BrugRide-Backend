import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { pool } from '../db/pool';
import { isOwnerEmail } from '../config';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      userEmail?: string;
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
    const { rows } = await pool.query('SELECT id, email FROM users WHERE id = $1', [sub]);
    if (!rows.length) {
      res.status(401).json({ message: 'User not found' });
      return;
    }
    req.userId = sub;
    req.userEmail = rows[0].email;
    next();
  } catch {
    res.status(401).json({ message: 'Invalid or expired token' });
  }
}

/** Only the people who run BrugRide (OWNER_EMAILS). Use after requireAuth. */
export function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (req.userEmail && isOwnerEmail(req.userEmail)) next();
  else res.status(403).json({ message: 'Only the BrugRide owner can do this.' });
}
