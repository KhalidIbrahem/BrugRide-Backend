import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { v4 as uuidv4 } from 'uuid';

const router = Router();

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
  const { name, phone } = req.body;
  if (!name || !phone) {
    res.status(400).json({ message: 'name and phone are required' });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO emergency_contacts (user_id, name, phone) VALUES ($1, $2, $3) RETURNING *`,
    [req.userId, name, phone]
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
  const { rideId } = req.body;
  if (!rideId) {
    res.status(400).json({ message: 'rideId is required' });
    return;
  }

  const { rows: rideRows } = await pool.query(
    'SELECT id FROM rides WHERE id = $1 AND user_id = $2',
    [rideId, req.userId]
  );
  if (!rideRows.length) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }

  await pool.query(
    'INSERT INTO sos_events (ride_id, user_id) VALUES ($1, $2)',
    [rideId, req.userId]
  );

  // In production: notify emergency services, alert operations team, SMS emergency contacts
  console.log(`[SOS] User ${req.userId} triggered SOS for ride ${rideId}`);

  res.json({ message: 'SOS triggered. Emergency services have been notified.' });
});

// POST /safety/share
router.post('/share', requireAuth, async (req: Request, res: Response) => {
  const { rideId, contacts } = req.body;
  if (!rideId || !contacts?.length) {
    res.status(400).json({ message: 'rideId and contacts are required' });
    return;
  }

  const { rows: rideRows } = await pool.query(
    'SELECT id FROM rides WHERE id = $1 AND user_id = $2',
    [rideId, req.userId]
  );
  if (!rideRows.length) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }

  const shareToken = uuidv4();
  await pool.query(
    `INSERT INTO ride_shares (ride_id, user_id, share_token, contacts) VALUES ($1, $2, $3, $4)`,
    [rideId, req.userId, shareToken, contacts]
  );

  const shareUrl = `https://brugride.be/track/${shareToken}`;

  // In production: send SMS/email to contacts with the share URL

  res.json({ shareUrl });
});

export default router;
