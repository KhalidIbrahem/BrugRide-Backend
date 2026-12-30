import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { isCoord, isText, isUuid } from '../utils/validate';

const router = Router();
const MAX_SAVED_PLACES = 20;

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Not found' });
});

// GET /places
router.get('/', requireAuth, async (req: Request, res: Response) => {
  const { rows } = await pool.query(
    'SELECT * FROM saved_places WHERE user_id = $1 ORDER BY created_at',
    [req.userId]
  );
  res.json(rows.map(formatPlace));
});

// POST /places
router.post('/', requireAuth, async (req: Request, res: Response) => {
  const { name, icon, location } = req.body ?? {};
  const locationName = location?.name;
  const hasLocationName = locationName !== undefined && locationName !== null && locationName !== '';
  if (!isText(name, 100) ||
      !isCoord(location?.latitude, location?.longitude) ||
      !isText(location?.address, 300) ||
      (hasLocationName && !isText(locationName, 150))) {
    res.status(400).json({ message: 'name and location (latitude, longitude, address) are required' });
    return;
  }

  const { rows: countRows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM saved_places WHERE user_id = $1',
    [req.userId]
  );
  if ((countRows[0]?.n ?? 0) >= MAX_SAVED_PLACES) {
    res.status(400).json({ message: `You can save at most ${MAX_SAVED_PLACES} places.` });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO saved_places (user_id, name, icon, location_lat, location_lng, location_address, location_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      req.userId,
      name.trim(),
      ['home', 'briefcase', 'star'].includes(icon) ? icon : 'star',
      location.latitude,
      location.longitude,
      location.address.trim(),
      hasLocationName ? locationName.trim() : null,
    ]
  );

  res.status(201).json(formatPlace(rows[0]));
});

// DELETE /places/:id
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  const { rowCount } = await pool.query(
    'DELETE FROM saved_places WHERE id = $1 AND user_id = $2',
    [req.params.id, req.userId]
  );
  if (!rowCount) {
    res.status(404).json({ message: 'Place not found' });
    return;
  }
  res.json({ message: 'Deleted' });
});

function formatPlace(row: any) {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    location: {
      latitude: parseFloat(row.location_lat),
      longitude: parseFloat(row.location_lng),
      address: row.location_address,
      name: row.location_name || undefined,
    },
  };
}

export default router;
