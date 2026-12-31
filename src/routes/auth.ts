import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { pool } from '../db/pool';
import { signToken } from '../utils/jwt';
import { sendVerificationEmail } from '../utils/email';
import { config, isOwnerEmail } from '../config';
import { findDriverForEmail, requireAuth } from '../middleware/auth';
import { canonicalEmail, isDisposableEmail, isEmail, isPhone, isText, isUuid } from '../utils/validate';
import { getClientIp, verifyTurnstile } from '../utils/turnstile';

const router = Router();

/** Domain-separated HMAC key for OTP hashing so the raw JWT secret is never reused directly. */
const OTP_HMAC_KEY = crypto.createHmac('sha256', config.jwt.secret).update('brugride-otp-v1').digest();

function generateCode(): string {
  const max = Math.pow(10, config.code.length);
  return String(crypto.randomInt(0, max)).padStart(config.code.length, '0');
}

// Codes are stored hashed, so a database leak does not expose live codes.
function hashCode(email: string, code: string): string {
  return crypto.createHmac('sha256', OTP_HMAC_KEY).update(`${email}:${code}`).digest('hex');
}

// Periodically purge expired verification codes instead of running DELETE on every /auth/code request
const cleanupInterval = setInterval(() => {
  pool.query(`DELETE FROM verification_codes WHERE expires_at < NOW() - INTERVAL '1 hour'`).catch((err) => {
    console.error('Verification code cleanup failed:', (err as Error).message);
  });
}, 15 * 60_000);
cleanupInterval.unref();

// POST /auth/code — send verification code
router.post('/code', async (req: Request, res: Response) => {
  const { email, turnstileToken } = req.body ?? {};

  const turnstile = await verifyTurnstile(turnstileToken, getClientIp(req), 'auth');
  if (!turnstile.ok) {
    res.status(400).json({ message: 'Please complete the human verification check and try again.' });
    return;
  }

  if (typeof email !== 'string' || !isEmail(email.trim())) {
    res.status(400).json({ message: 'Please enter a valid email address.' });
    return;
  }

  const normalized = email.trim().toLowerCase();
  if (isDisposableEmail(normalized)) {
    res.status(400).json({ message: 'Please use a permanent email address rather than a disposable inbox.' });
    return;
  }

  const canonical = canonicalEmail(normalized);

  const { rowCount: banned } = await pool.query(
    'SELECT 1 FROM users WHERE canonical_email = $1 AND is_banned = true LIMIT 1',
    [canonical]
  );
  if (banned) {
    res.status(403).json({ message: 'This account has been suspended. Please contact BrugRide.' });
    return;
  }

  const { rows: recent } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM verification_codes
     WHERE canonical_email = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
    [canonical]
  );
  if (recent[0].n >= 4) {
    res.status(429).json({ message: 'Too many codes requested. Try again in 15 minutes.' });
    return;
  }

  const code = generateCode();
  const expiresAt = new Date(Date.now() + config.code.expiryMinutes * 60_000);

  // Invalidate any prior unused codes for the same email before issuing a fresh one
  await pool.query(
    `UPDATE verification_codes SET used = true
     WHERE (email = $1 OR canonical_email = $2) AND used = false`,
    [normalized, canonical]
  );

  const { rows } = await pool.query(
    `INSERT INTO verification_codes (email, canonical_email, code, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING session_id`,
    [normalized, canonical, hashCode(normalized, code), expiresAt]
  );

  try {
    const delivery = await sendVerificationEmail(normalized, code);
    res.json({ sessionId: rows[0].session_id, delivery });
  } catch (err: any) {
    console.error('Verification email failed:', {
      message: err?.message,
      code: err?.code,
      responseCode: err?.responseCode,
      command: err?.command,
      response: err?.response,
    });
    await pool.query('DELETE FROM verification_codes WHERE session_id = $1', [rows[0].session_id]);
    res.status(502).json({ message: "We couldn't send the email. Please try again in a moment." });
  }
});

// POST /auth/verify — verify code and sign in
router.post('/verify', async (req: Request, res: Response) => {
  const { sessionId, code, email } = req.body ?? {};
  if (!isUuid(sessionId) || typeof code !== 'string' || typeof email !== 'string' || !isEmail(email.trim())) {
    res.status(400).json({ message: 'sessionId, code, and email are required' });
    return;
  }

  const normalized = email.trim().toLowerCase();
  const canonical = canonicalEmail(normalized);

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

  const { rowCount: banned } = await pool.query(
    'SELECT 1 FROM users WHERE (email = $1 OR canonical_email = $2) AND is_banned = true LIMIT 1',
    [normalized, canonical]
  );
  if (banned) {
    res.status(403).json({ message: 'This account has been suspended. Please contact BrugRide.' });
    return;
  }

  let { rows: userRows } = await pool.query('SELECT * FROM users WHERE email = $1', [normalized]);

  if (!userRows.length) {
    const result = await pool.query(
      'INSERT INTO users (email, canonical_email) VALUES ($1, $2) RETURNING *',
      [normalized, canonical]
    );
    userRows = result.rows;

    await pool.query(
      `INSERT INTO payment_methods (user_id, type, label, is_default) VALUES ($1, 'cash', 'Pay in the taxi', true)`,
      [userRows[0].id]
    );
  } else if (!userRows[0].canonical_email) {
    await pool.query('UPDATE users SET canonical_email = $1 WHERE id = $2', [canonical, userRows[0].id]);
  }

  const user = userRows[0];
  const token = signToken(user.id, user.token_version ?? 1);

  res.json({
    token,
    user: await formatUser(user),
  });
});

// POST /auth/logout — remove push subscription and optionally revoke all active sessions
router.post('/logout', requireAuth, async (req: Request, res: Response) => {
  const { pushEndpoint, allDevices } = req.body ?? {};

  if (allDevices === true) {
    await pool.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [req.userId]);
    await pool.query('DELETE FROM push_subscriptions WHERE user_id = $1', [req.userId]);
  } else if (typeof pushEndpoint === 'string' && pushEndpoint.trim()) {
    await pool.query(
      'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2',
      [pushEndpoint.trim(), req.userId]
    );
  }

  res.json({ ok: true });
});

// GET /auth/me
router.get('/me', requireAuth, async (req: Request, res: Response) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
  if (!rows.length) {
    res.status(404).json({ message: 'User not found' });
    return;
  }
  res.json(await formatUser(rows[0]));
});

// PATCH /auth/me
router.patch('/me', requireAuth, async (req: Request, res: Response) => {
  const { firstName, lastName, phone } = req.body ?? {};
  const invalidName = [firstName, lastName].some(
    (v) => v !== undefined && (typeof v !== 'string' || (v.trim() !== '' && !isText(v, 100)) || v.length > 100)
  );
  if (invalidName || (phone !== undefined && (typeof phone !== 'string' || phone.length > 50))) {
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

  res.json(await formatUser(rows[0]));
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

async function formatUser(row: any) {
  const owner = isOwnerEmail(row.email);
  const driverId = await findDriverForEmail(row.email);
  const role: 'owner' | 'driver' | 'customer' = owner ? 'owner' : driverId ? 'driver' : 'customer';
  return {
    id: row.id,
    email: row.email,
    role,
    driverId: driverId || undefined,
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
