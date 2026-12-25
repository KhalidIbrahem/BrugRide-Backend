import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';

const router = Router();

// GET /payments
router.get('/', requireAuth, async (req: Request, res: Response) => {
  const { rows } = await pool.query(
    'SELECT * FROM payment_methods WHERE user_id = $1 ORDER BY is_default DESC, created_at',
    [req.userId]
  );
  res.json(rows.map(formatPayment));
});

// POST /payments
router.post('/', requireAuth, async (req: Request, res: Response) => {
  const { type, label, last4 } = req.body;
  if (!type || !label) {
    res.status(400).json({ message: 'type and label are required' });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO payment_methods (user_id, type, label, last4)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [req.userId, type, label, last4 || null]
  );

  res.status(201).json(formatPayment(rows[0]));
});

// DELETE /payments/:id
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  const { rowCount } = await pool.query(
    'DELETE FROM payment_methods WHERE id = $1 AND user_id = $2',
    [req.params.id, req.userId]
  );
  if (!rowCount) {
    res.status(404).json({ message: 'Payment method not found' });
    return;
  }
  res.json({ message: 'Deleted' });
});

// POST /payments/:id/default
router.post('/:id/default', requireAuth, async (req: Request, res: Response) => {
  await pool.query('UPDATE payment_methods SET is_default = false WHERE user_id = $1', [req.userId]);
  const { rowCount } = await pool.query(
    'UPDATE payment_methods SET is_default = true WHERE id = $1 AND user_id = $2',
    [req.params.id, req.userId]
  );
  if (!rowCount) {
    res.status(404).json({ message: 'Payment method not found' });
    return;
  }
  res.json({ message: 'Default set' });
});

function formatPayment(row: any) {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    last4: row.last4 || undefined,
    isDefault: row.is_default,
  };
}

export default router;
