import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { signToken } from '../utils/jwt';
import { sendVerificationEmail } from '../utils/email';
import { config, isOwnerEmail } from '../config';
import { requireAuth } from '../middleware/auth';
import crypto from 'crypto';
import { isEmail, isPhone, isUuid } from '../utils/validate';

const router = Router();

function generateCode(): string {
  const max = Math.pow(10, config.code.length);
  return String(crypto.randomInt(0, max)).padStart(config.code.length, '0');
}

// Codes are stored hashed, so a database leak does not expose live codes.
function hashCode(email: string, code: string): string {
  return crypto.createHmac('sha256', config.jwt.secret).update(`${email}:${code}`).digest('hex');
}

// POST /auth/code — send verification code
router.post('/code', async (req: Request, res: Response) => {
  const { email } = req.body;
  if (typeof email !== 'string' || !isEmail(email.trim())) {
    res.status(400).json({ message: 'Please enter a valid email address.' });
    return;
  }

  const normalized = email.trim().toLowerCase();

  await pool.query(`DELETE FROM verification_codes WHERE expires_at < NOW() - INTERVAL '1 day'`);
  const { rows: recent } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM verification_codes
     WHERE email = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
    [normalized]
  );
  if (recent[0].n >= 5) {
    res.status(429).json({ message: 'Too many codes requested. Try again in 15 minutes.' });
    return;
  }

  const code = generateCode();
  const expiresAt = new Date(Date.now() + config.code.expiryMinutes * 60_000);

  const { rows } = await pool.query(
    `INSERT INTO verification_codes (email, code, expires_at)
     VALUES ($1, $2, $3)
     RETURNING session_id`,
    [normalized, hashCode(normalized, code), expiresAt]
  );

  try {
    const delivery = await sendVerificationEmail(normalized, code);
    res.json({ sessionId: rows[0].session_id, delivery });
  } catch (err) {
    console.error('Verification email failed:', (err as Error).message);
    await pool.query('DELETE FROM verification_codes WHERE session_id = $1', [rows[0].session_id]);
    res.status(502).json({ message: "We couldn't send the email. Please try again in a moment." });
  }
});

// POST /auth/verify — verify code and sign in
router.post('/verify', async (req: Request, res: Response) => {
  const { sessionId, code, email } = req.body;
  if (!isUuid(sessionId) || typeof code !== 'string' || typeof email !== 'string') {
    res.status(400).json({ message: 'sessionId, code, and email are required' });
    return;
  }

  const normalized = email.trim().toLowerCase();

  const { rows: codeRows } = await pool.query(
    `UPDATE verification_codes SET attempts = attempts + 1
     WHERE session_id = $1 AND email = $2
       AND used = false AND expires_at > NOW() AND attempts < $3
     RETURNING id, code`,
    [sessionId, normalized, config.code.maxAttempts]
  );

  const matches = codeRows.length > 0 && crypto.timingSafeEqual(
    crypto.createHash('sha256').update(codeRows[0].code).digest(),
    crypto.createHash('sha256').update(hashCode(normalized, code)).digest()
  );
  // Only one request can turn the code from unused to used.
  const claimed = matches && (await pool.query(
    'UPDATE verification_codes SET used = true WHERE id = $1 AND used = false', [codeRows[0].id]
  )).rowCount;

  if (!claimed) {
    res.status(401).json({ message: 'Invalid or expired code' });
    return;
  }

  let { rows: userRows } = await pool.query('SELECT * FROM users WHERE email = $1', [normalized]);

  if (!userRows.length) {
    const result = await pool.query(
      'INSERT INTO users (email) VALUES ($1) RETURNING *',
      [normalized]
    );
    userRows = result.rows;

    await pool.query(
      `INSERT INTO payment_methods (user_id, type, label, is_default) VALUES ($1, 'cash', 'Pay in the taxi', true)`,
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
  const invalid = [[firstName, 100], [lastName, 100], [phone, 50]].some(
    ([v, max]) => v !== undefined && (typeof v !== 'string' || v.length > (max as number))
  );
  if (invalid) {
    res.status(400).json({ message: 'Please check your profile details.' });
    return;
  }
  if (typeof phone === 'string' && phone.trim() !== '' && !isPhone(phone)) {
    res.status(400).json({ message: 'Please enter a valid phone number.' });
    return;
  }

  const updates: string[] = [];
  const values: any[] = [];
  let idx = 1;

  if (firstName !== undefined) {
    updates.push(`first_name = $${idx++}`);
    values.push(firstName.trim());
  }
  if (lastName !== undefined) {
    updates.push(`last_name = $${idx++}`);
    values.push(lastName.trim());
  }
  if (phone !== undefined) {
    updates.push(`phone = $${idx++}`);
    values.push(phone.trim() || null);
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
  const { rowCount: active } = await pool.query(
    `SELECT 1 FROM rides WHERE user_id = $1 AND status NOT IN ('completed', 'cancelled') LIMIT 1`,
    [req.userId]
  );
  if (active) {
    res.status(409).json({ message: 'Finish or cancel your current ride before deleting your account.' });
    return;
  }
  await pool.query('DELETE FROM users WHERE id = $1', [req.userId]);
  res.json({ message: 'Account deleted' });
});

function formatUser(row: any) {
  return {
    id: row.id,
    email: row.email,
    role: isOwnerEmail(row.email) ? 'owner' : 'customer',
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
