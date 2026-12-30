import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { config } from '../config';
import { isCoord, isText, isUuid } from '../utils/validate';
import { isVehicleType, quote } from '../utils/fare';
import { RIDE_SELECT, expireStaleSearchingRides, formatRide, loadRide, recordCompletion, vehicleLabel } from '../utils/rideData';
import { notifyOwnersOfCancellation, notifyOwnersOfRequest } from '../utils/notify';

const router = Router();

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Ride not found' });
});

/** Demo mode only: move a simulated ride along by its age, so the flow can be tried without a driver. */
async function advanceDemoRide(rideId: string, userId: string) {
  if (!config.demoRides) return;
  const { rows } = await pool.query(
    `UPDATE rides r SET status = s.next,
       completed_at = CASE WHEN s.next = 'completed' THEN NOW() ELSE NULL END
     FROM (
       SELECT r2.id, r2.status AS prev, CASE
         WHEN r2.created_at < NOW() - INTERVAL '40 seconds' THEN 'completed'
         WHEN r2.created_at < NOW() - INTERVAL '20 seconds' THEN 'in_progress'
         WHEN r2.created_at < NOW() - INTERVAL '8 seconds' THEN 'driver_arriving'
         ELSE 'driver_assigned' END AS next
       FROM rides r2 JOIN drivers d ON d.id = r2.driver_id AND d.is_demo
       WHERE r2.id = $1 AND r2.user_id = $2
         AND r2.status IN ('driver_assigned', 'driver_arriving', 'in_progress')
       FOR UPDATE OF r2
     ) s WHERE r.id = s.id AND s.prev <> s.next
     RETURNING r.status, r.driver_id`,
    [rideId, userId]
  );
  if (rows[0]?.status === 'completed') await recordCompletion(rows[0].driver_id, userId);
}

/** Demo mode only: finish simulated trips nobody is watching any more, so their sample drivers are free again. */
async function finishAbandonedDemoRides() {
  if (!config.demoRides) return;
  const { rows } = await pool.query(
    `UPDATE rides r SET status = 'completed', completed_at = NOW()
     FROM drivers d
     WHERE d.id = r.driver_id AND d.is_demo
       AND r.status IN ('driver_assigned', 'driver_arriving', 'in_progress')
       AND r.created_at < NOW() - INTERVAL '40 seconds'
     RETURNING r.driver_id, r.user_id`
  );
  for (const r of rows) await recordCompletion(r.driver_id, r.user_id);
}

/** Demo mode only: give the ride to a sample driver straight away. */
async function assignDemoDriver(rideId: string) {
  const { rows } = await pool.query(
    `UPDATE drivers SET is_available = false
     WHERE id = (
       SELECT id FROM drivers WHERE is_demo AND is_available
       ORDER BY random() LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     RETURNING *`
  );
  const driver = rows[0];
  if (!driver) return;
  await pool.query(`UPDATE rides SET driver_id = $1, status = 'driver_assigned' WHERE id = $2`, [driver.id, rideId]);
  await pool.query(
    `INSERT INTO ride_driver_events (ride_id, driver_id, driver_name, vehicle, license_plate) VALUES ($1, $2, $3, $4, $5)`,
    [rideId, driver.id, `${driver.first_name} ${driver.last_name}`.trim(), vehicleLabel(driver), driver.license_plate]
  );
}

// POST /rides/estimate
router.post('/estimate', requireAuth, async (req: Request, res: Response) => {
  const { pickup, dropoff } = req.body;
  if (!isCoord(pickup?.lat, pickup?.lng) || !isCoord(dropoff?.lat, dropoff?.lng)) {
    res.status(400).json({ message: 'pickup and dropoff with lat/lng are required' });
    return;
  }
  res.json(await quote(pickup, dropoff));
});

// POST /rides — ask for a ride
router.post('/', requireAuth, async (req: Request, res: Response) => {
  const {
    pickupLat, pickupLng, pickupAddress,
    dropoffLat, dropoffLng, dropoffAddress,
    vehicleType, paymentMethodId, note,
  } = req.body;

  if (!isCoord(pickupLat, pickupLng) || !isCoord(dropoffLat, dropoffLng) ||
      !isText(pickupAddress, 300) || !isText(dropoffAddress, 300) || !isVehicleType(vehicleType) ||
      (note !== undefined && note !== '' && !isText(note, 500))) {
    res.status(400).json({ message: 'Missing or invalid ride details' });
    return;
  }

  await finishAbandonedDemoRides();
  await expireStaleSearchingRides();

  // Compute the fare before locking so the external routing call never holds a DB lock
  const price = await quote({ lat: pickupLat, lng: pickupLng }, { lat: dropoffLat, lng: dropoffLng });

  const client = await pool.connect();
  let rideId: string;
  try {
    await client.query('BEGIN');
    // Serialize concurrent booking requests from the same customer to prevent duplicate rides
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [req.userId]);

    const { rowCount: stillActive } = await client.query(
      `SELECT 1 FROM rides WHERE user_id = $1 AND status NOT IN ('completed', 'cancelled') LIMIT 1`,
      [req.userId]
    );
    if (stillActive) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'You already have a ride in progress.' });
      return;
    }

    // A payment method must belong to the customer who is booking.
    const { rows: payment } = isUuid(paymentMethodId)
      ? await client.query('SELECT id FROM payment_methods WHERE id = $1 AND user_id = $2', [paymentMethodId, req.userId])
      : { rows: [] };

    const { rows } = await client.query(
      `INSERT INTO rides (user_id, pickup_lat, pickup_lng, pickup_address,
         dropoff_lat, dropoff_lng, dropoff_address, vehicle_type, fare, distance, duration,
         payment_method_id, note, fixed_route)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id`,
      [req.userId, pickupLat, pickupLng, pickupAddress.trim(),
       dropoffLat, dropoffLng, dropoffAddress.trim(), vehicleType,
       price.fares[vehicleType as keyof typeof price.fares], price.distance, price.duration,
       payment[0]?.id ?? null, note?.trim() || null,
       price.fixed[vehicleType as keyof typeof price.fixed] ? price.fixedRoute : null]
    );
    rideId = rows[0].id;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  if (config.demoRides) await assignDemoDriver(rideId);

  const ride = (await loadRide(rideId))!;
  // A real ride waits for the owner to choose the driver.
  if (!config.demoRides) notifyOwnersOfRequest(ride);
  res.status(201).json(formatRide(ride));
});

// GET /rides/:id
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  await advanceDemoRide(req.params.id as string, req.userId!);
  await expireStaleSearchingRides();
  const ride = await loadRide(req.params.id as string);
  if (!ride || ride.user_id !== req.userId) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }
  res.json(formatRide(ride));
});

// POST /rides/:id/cancel
router.post('/:id/cancel', requireAuth, async (req: Request, res: Response) => {
  const reason = isText(req.body?.reason, 500) ? req.body.reason : null;
  const { rows } = await pool.query(
    `UPDATE rides SET status = 'cancelled', cancel_reason = COALESCE($1, 'Cancelled by the customer')
     WHERE id = $2 AND user_id = $3 AND status IN ('searching', 'driver_assigned', 'driver_arriving')
     RETURNING id, driver_id`,
    [reason, req.params.id, req.userId]
  );

  if (!rows.length) {
    res.status(400).json({ message: 'Ride cannot be cancelled' });
    return;
  }

  if (rows[0].driver_id) {
    await pool.query('UPDATE drivers SET is_available = true WHERE id = $1', [rows[0].driver_id]);
  }

  const ride = (await loadRide(rows[0].id))!;
  if (!config.demoRides) notifyOwnersOfCancellation(ride);
  res.json(formatRide(ride));
});

// POST /rides/:id/rate
router.post('/:id/rate', requireAuth, async (req: Request, res: Response) => {
  const { rating, comment } = req.body;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    res.status(400).json({ message: 'Rating must be between 1 and 5' });
    return;
  }

  const { rows } = await pool.query(
    `UPDATE rides SET rating = $1, rating_comment = $2
     WHERE id = $3 AND user_id = $4 AND status = 'completed'
     RETURNING driver_id`,
    [rating, isText(comment, 1000) ? comment : null, req.params.id, req.userId]
  );

  if (!rows.length) {
    res.status(400).json({ message: 'Ride not found or not completed' });
    return;
  }

  if (rows[0].driver_id) {
    await pool.query(
      `UPDATE drivers SET rating = (
         SELECT COALESCE(AVG(r.rating), 5) FROM rides r WHERE r.driver_id = $1 AND r.rating IS NOT NULL
       ) WHERE id = $1`,
      [rows[0].driver_id]
    );
  }

  res.json({ message: 'Rating submitted' });
});

// GET /rides?page=1 — ride history
router.get('/', requireAuth, async (req: Request, res: Response) => {
  await expireStaleSearchingRides();
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = 20;

  const { rows: countRows } = await pool.query('SELECT COUNT(*)::int AS n FROM rides WHERE user_id = $1', [req.userId]);
  const { rows } = await pool.query(
    `${RIDE_SELECT} WHERE r.user_id = $1 ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`,
    [req.userId, limit, (page - 1) * limit]
  );

  res.json({ rides: rows.map(formatRide), total: countRows[0].n, page });
});

export default router;
