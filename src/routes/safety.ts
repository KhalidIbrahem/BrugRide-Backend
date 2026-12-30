import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { config } from '../config';
import { isPhone, isText, isUuid } from '../utils/validate';

const router = Router();
const MAX_EMERGENCY_CONTACTS = 10;
const MAX_RIDE_SHARES = 10;
const MAX_SOS_PER_10_MIN = 3;

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Not found' });
});

// GET /safety/contacts
router.get('/contacts', requireAuth, async (req: Request, res: Response) => {
  const { rows } = await pool.query(
    'SELECT * FROM emergency_contacts WHERE user_id = $1 ORDER BY created_at',
    [req.userId]
  );
  res.json(rows.map(r => ({ id: r.id, name: r.name, phone: r.phone })));
});

// POST /safety/contacts
router.post('/contacts', requireAuth, async (req: Request, res: Response) => {
  const { name, phone } = req.body ?? {};
  if (!isText(name, 100) || !isPhone(phone)) {
    res.status(400).json({ message: 'A valid name and phone number are required' });
    return;
  }

  const { rows: countRows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM emergency_contacts WHERE user_id = $1',
    [req.userId]
  );
  if ((countRows[0]?.n ?? 0) >= MAX_EMERGENCY_CONTACTS) {
    res.status(400).json({ message: `You can save at most ${MAX_EMERGENCY_CONTACTS} emergency contacts.` });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO emergency_contacts (user_id, name, phone) VALUES ($1, $2, $3) RETURNING *`,
    [req.userId, name.trim(), phone.trim()]
  );

  res.status(201).json({ id: rows[0].id, name: rows[0].name, phone: rows[0].phone });
});

// DELETE /safety/contacts/:id
router.delete('/contacts/:id', requireAuth, async (req: Request, res: Response) => {
  const { rowCount } = await pool.query(
    'DELETE FROM emergency_contacts WHERE id = $1 AND user_id = $2',
    [req.params.id, req.userId]
  );
  if (!rowCount) {
    res.status(404).json({ message: 'Contact not found' });
    return;
  }
  res.json({ message: 'Deleted' });
});

// POST /safety/sos
router.post('/sos', requireAuth, async (req: Request, res: Response) => {
  const { rideId } = req.body ?? {};
  if (!isUuid(rideId)) {
    res.status(400).json({ message: 'rideId is required' });
    return;
  }

  const { rows: rideRows } = await pool.query(
    `SELECT id FROM rides WHERE id = $1 AND user_id = $2 AND status NOT IN ('completed', 'cancelled')`,
    [rideId, req.userId]
  );
  if (!rideRows.length) {
    res.status(404).json({ message: 'Active ride not found' });
    return;
  }

  const { rows: recentSos } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM sos_events
     WHERE user_id = $1 AND triggered_at > NOW() - INTERVAL '10 minutes'`,
    [req.userId]
  );
  if ((recentSos[0]?.n ?? 0) >= MAX_SOS_PER_10_MIN) {
    res.status(429).json({ message: 'SOS already recorded. Call 112 now for emergency help.' });
    return;
  }

  await pool.query(
    'INSERT INTO sos_events (ride_id, user_id) VALUES ($1, $2)',
    [rideId, req.userId]
  );

  // This only records the event. It does NOT contact anyone, so the reply must say so.
  console.log(`[SOS] User ${req.userId} triggered SOS for ride ${rideId}`);

  res.json({ message: 'SOS recorded. Call 112 now for emergency help.' });
});

// POST /safety/share
router.post('/share', requireAuth, async (req: Request, res: Response) => {
  const { rideId, contacts } = req.body ?? {};
  if (!isUuid(rideId) || !Array.isArray(contacts) || !contacts.length || contacts.length > 20 || !contacts.every(c => isText(c, 100))) {
    res.status(400).json({ message: 'rideId and contacts are required' });
    return;
  }

  const { rows: rideRows } = await pool.query(
    `SELECT id FROM rides WHERE id = $1 AND user_id = $2 AND status NOT IN ('completed', 'cancelled')`,
    [rideId, req.userId]
  );
  if (!rideRows.length) {
    res.status(404).json({ message: 'Active ride not found' });
    return;
  }

  const { rows: shareCount } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM ride_shares WHERE ride_id = $1',
    [rideId]
  );
  if ((shareCount[0]?.n ?? 0) >= MAX_RIDE_SHARES) {
    res.status(429).json({ message: 'Maximum share links reached for this ride.' });
    return;
  }

  const shareToken = crypto.randomUUID();
  await pool.query(
    `INSERT INTO ride_shares (ride_id, user_id, share_token, contacts) VALUES ($1, $2, $3, $4)`,
    [rideId, req.userId, shareToken, contacts]
  );

  const shareUrl = `${config.publicUrl}/track/${shareToken}`;

  // In production: send SMS/email to contacts with the share URL

  res.json({ shareUrl });
});

export default router;
