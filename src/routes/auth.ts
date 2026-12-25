import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { signToken } from '../utils/jwt';
import { sendVerificationEmail } from '../utils/email';
import { config } from '../config';
import { requireAuth } from '../middleware/auth';
import crypto from 'crypto';

const router = Router();

function generateCode(): string {
  const max = Math.pow(10, config.code.length);
  return String(crypto.randomInt(0, max)).padStart(config.code.length, '0');
}

// POST /auth/code — send verification code
router.post('/code', async (req: Request, res: Response) => {
  const { email } = req.body;
  if (!email || typeof email !== 'string') {
    res.status(400).json({ message: 'Email is required' });
    return;
  }

  const normalized = email.trim().toLowerCase();
  const code = generateCode();
  const expiresAt = new Date(Date.now() + config.code.expiryMinutes * 60_000);

  const { rows } = await pool.query(
    `INSERT INTO verification_codes (email, code, expires_at)
     VALUES ($1, $2, $3)
     RETURNING session_id`,
    [normalized, code, expiresAt]
  );

  await sendVerificationEmail(normalized, code);

  res.json({ sessionId: rows[0].session_id });
});

// POST /auth/verify — verify code and sign in
router.post('/verify', async (req: Request, res: Response) => {
  const { sessionId, code, email } = req.body;
  if (!sessionId || !code || !email) {
    res.status(400).json({ message: 'sessionId, code, and email are required' });
    return;
  }

  const normalized = email.trim().toLowerCase();

  const { rows: codeRows } = await pool.query(
    `SELECT id FROM verification_codes
     WHERE session_id = $1 AND code = $2 AND email = $3
       AND used = false AND expires_at > NOW()`,
    [sessionId, code, normalized]
  );

  if (!codeRows.length) {
    res.status(401).json({ message: 'Invalid or expired code' });
    return;
  }

  await pool.query('UPDATE verification_codes SET used = true WHERE id = $1', [codeRows[0].id]);

  let { rows: userRows } = await pool.query('SELECT * FROM users WHERE email = $1', [normalized]);

  if (!userRows.length) {
    const result = await pool.query(
      'INSERT INTO users (email) VALUES ($1) RETURNING *',
      [normalized]
    );
    userRows = result.rows;

    await pool.query(
      `INSERT INTO payment_methods (user_id, type, label, is_default) VALUES ($1, 'cash', 'Cash', true)`,
      [userRows[0].id]
    );
  }

  const user = userRows[0];
  const token = signToken(user.id);

  res.json({
    token,
    user: formatUser(user),
  });
});

// GET /auth/me
router.get('/me', requireAuth, async (req: Request, res: Response) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
  if (!rows.length) {
    res.status(404).json({ message: 'User not found' });
    return;
  }
  res.json(formatUser(rows[0]));
});

// PATCH /auth/me
router.patch('/me', requireAuth, async (req: Request, res: Response) => {
  const { firstName, lastName, phone } = req.body;
  const updates: string[] = [];
  const values: any[] = [];
  let idx = 1;

  if (firstName !== undefined) {
    updates.push(`first_name = $${idx++}`);
    values.push(firstName);
  }
  if (lastName !== undefined) {
    updates.push(`last_name = $${idx++}`);
    values.push(lastName);
  }
  if (phone !== undefined) {
    updates.push(`phone = $${idx++}`);
    values.push(phone || null);
  }

  if (!updates.length) {
    res.status(400).json({ message: 'No fields to update' });
    return;
  }

  values.push(req.userId);
  const { rows } = await pool.query(
    `UPDATE users SET ${updates.join(', ')} WHERE id = $${idx} RETURNING *`,
    values
  );

  res.json(formatUser(rows[0]));
});

// DELETE /auth/me
router.delete('/me', requireAuth, async (req: Request, res: Response) => {
  await pool.query('DELETE FROM users WHERE id = $1', [req.userId]);
  res.json({ message: 'Account deleted' });
});

function formatUser(row: any) {
  return {
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone || undefined,
    avatarUrl: row.avatar_url || undefined,
    rating: parseFloat(row.rating),
    totalRides: row.total_rides,
    createdAt: row.created_at,
  };
}

export default router;
