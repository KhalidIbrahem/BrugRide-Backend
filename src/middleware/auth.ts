import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { pool } from '../db/pool';
import { config, isOwnerEmail } from '../config';
import { isUuid } from '../utils/validate';

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      userEmail?: string;
      driverId?: string;
    }
  }
}

/** Resolves the active driver record linked to a signed-in email (or the owner's driver row). */
export async function findDriverForEmail(email: string): Promise<string | null> {
  const normalized = email.trim().toLowerCase();
  const { rows } = await pool.query(
    `SELECT id FROM drivers
     WHERE LOWER(email) = $1 AND is_active = true AND (NOT is_demo OR $2::boolean)
     LIMIT 1`,
    [normalized, config.demoRides]
  );
  if (rows[0]?.id) return rows[0].id as string;

  if (isOwnerEmail(normalized)) {
    const { rows: ownerRows } = await pool.query(
      `SELECT id FROM drivers WHERE is_owner = true AND is_active = true LIMIT 1`
    );
    if (ownerRows[0]?.id) return ownerRows[0].id as string;
  }
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ message: 'Missing authorization token' });
    return;
  }

  let sub: string;
  let tv: number | undefined;
  try {
    const payload = verifyToken(header.slice(7));
    sub = payload.sub;
    tv = payload.tv;
  } catch {
    res.status(401).json({ message: 'Invalid or expired token' });
    return;
  }

  if (!isUuid(sub)) {
    res.status(401).json({ message: 'Invalid or expired token' });
    return;
  }

  try {
    const { rows } = await pool.query(
      'SELECT id, email, is_banned, token_version FROM users WHERE id = $1',
      [sub]
    );
    if (!rows.length) {
      res.status(401).json({ message: 'User not found' });
      return;
    }
    const user = rows[0];
    if (user.is_banned) {
      res.status(403).json({ message: 'This account has been suspended. Please contact BrugRide.' });
      return;
    }
    if ((tv ?? 1) !== user.token_version) {
      res.status(401).json({ message: 'Session expired. Please sign in again.' });
      return;
    }
    req.userId = user.id;
    req.userEmail = user.email;
    next();
  } catch (err) {
    next(err);
  }
}

/** Only the people who run BrugRide (OWNER_EMAILS). Use after requireAuth. */
export function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (req.userEmail && isOwnerEmail(req.userEmail)) next();
  else res.status(403).json({ message: 'Only the BrugRide owner can do this.' });
}

/** Active registered BrugRide drivers (and owners linked to a driver profile). Use after requireAuth. */
export async function requireDriver(req: Request, res: Response, next: NextFunction) {
  if (!req.userEmail) {
    res.status(403).json({ message: 'Only registered BrugRide drivers can do this.' });
    return;
  }
  try {
    const driverId = await findDriverForEmail(req.userEmail);
    if (!driverId) {
      res.status(403).json({ message: 'Only registered BrugRide drivers can do this.' });
      return;
    }
    req.driverId = driverId;
    next();
  } catch (err) {
    next(err);
  }
}
