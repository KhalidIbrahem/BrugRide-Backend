import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { isUuid } from '../utils/validate';

const router = Router();
const MAX_PAYMENT_METHODS = 5;

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Not found' });
});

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
  const body = req.body ?? {};
  // Customers pay the driver in the taxi (cash, card or Payconiq). Paying in the app needs a payment provider.
  if (body.type !== 'cash') {
    res.status(400).json({ message: 'Payment is made in the taxi: cash, card or Payconiq.' });
    return;
  }

  const { rows: countRows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM payment_methods WHERE user_id = $1',
    [req.userId]
  );
  if ((countRows[0]?.n ?? 0) >= MAX_PAYMENT_METHODS) {
    res.status(400).json({ message: `You can save at most ${MAX_PAYMENT_METHODS} payment methods.` });
    return;
  }

  const { rows } = await pool.query(
    `INSERT INTO payment_methods (user_id, type, label, last4)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [req.userId, 'cash', 'Pay in the taxi', null]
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
  const { rowCount } = await pool.query(
    `UPDATE payment_methods SET is_default = (id = $1)
     WHERE user_id = $2 AND EXISTS (SELECT 1 FROM payment_methods WHERE id = $1 AND user_id = $2)`,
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
