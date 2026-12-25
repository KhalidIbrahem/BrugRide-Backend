import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth } from '../middleware/auth';
import { calculateFare, haversineDistance, estimateDuration } from '../utils/fare';

const router = Router();

// POST /rides/estimate
router.post('/estimate', requireAuth, async (req: Request, res: Response) => {
  const { pickup, dropoff } = req.body;
  if (!pickup?.lat || !pickup?.lng || !dropoff?.lat || !dropoff?.lng) {
    res.status(400).json({ message: 'pickup and dropoff with lat/lng are required' });
    return;
  }

  const distance = haversineDistance(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
  const duration = estimateDuration(distance);

  const fares: Record<string, number> = {
    standard: Math.round(calculateFare(distance, duration, 'standard') * 100) / 100,
    comfort: Math.round(calculateFare(distance, duration, 'comfort') * 100) / 100,
    vip: Math.round(calculateFare(distance, duration, 'vip') * 100) / 100,
  };

  res.json({ distance: Math.round(distance * 100) / 100, duration, fares });
});

// POST /rides — create a new ride
router.post('/', requireAuth, async (req: Request, res: Response) => {
  const {
    pickupLat, pickupLng, pickupAddress,
    dropoffLat, dropoffLng, dropoffAddress,
    vehicleType, paymentMethodId,
  } = req.body;

  if (!pickupLat || !pickupAddress || !dropoffLat || !dropoffAddress || !vehicleType) {
    res.status(400).json({ message: 'Missing required ride fields' });
    return;
  }

  const distance = haversineDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const duration = estimateDuration(distance);
  const fare = Math.round(calculateFare(distance, duration, vehicleType) * 100) / 100;

  const { rows } = await pool.query(
    `INSERT INTO rides (user_id, pickup_lat, pickup_lng, pickup_address,
       dropoff_lat, dropoff_lng, dropoff_address, vehicle_type, fare, distance, duration, payment_method_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [req.userId, pickupLat, pickupLng, pickupAddress,
     dropoffLat, dropoffLng, dropoffAddress, vehicleType,
     fare, Math.round(distance * 100) / 100, duration,
     paymentMethodId && paymentMethodId.match(/^[0-9a-f-]{36}$/) ? paymentMethodId : null]
  );

  // Auto-assign an available driver matching the vehicle type
  const { rows: drivers } = await pool.query(
    `UPDATE drivers SET is_available = false
     WHERE id = (
       SELECT id FROM drivers
       WHERE is_available = true AND vehicle_type = $1
       ORDER BY random() LIMIT 1
     )
     RETURNING *`,
    [vehicleType]
  );

  if (drivers.length) {
    await pool.query(
      `UPDATE rides SET driver_id = $1, status = 'driver_assigned' WHERE id = $2`,
      [drivers[0].id, rows[0].id]
    );
    rows[0].driver_id = drivers[0].id;
    rows[0].status = 'driver_assigned';
  }

  const ride = await getRideWithDetails(rows[0].id);
  const { _userId, ...result } = ride as any;
  res.status(201).json(result);
});

// GET /rides/:id
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  const ride = await getRideWithDetails(req.params.id as string);
  if (!ride || (ride as any)._userId !== req.userId) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }
  const { _userId, ...result } = ride as any;
  res.json(result);
});

// POST /rides/:id/cancel
router.post('/:id/cancel', requireAuth, async (req: Request, res: Response) => {
  const { reason } = req.body;
  const { rows } = await pool.query(
    `UPDATE rides SET status = 'cancelled', cancel_reason = $1
     WHERE id = $2 AND user_id = $3 AND status IN ('searching', 'driver_assigned', 'driver_arriving')
     RETURNING *`,
    [reason || null, req.params.id, req.userId]
  );

  if (!rows.length) {
    res.status(400).json({ message: 'Ride cannot be cancelled' });
    return;
  }

  if (rows[0].driver_id) {
    await pool.query('UPDATE drivers SET is_available = true WHERE id = $1', [rows[0].driver_id]);
  }

  const ride = await getRideWithDetails(rows[0].id);
  res.json(ride);
});

// POST /rides/:id/rate
router.post('/:id/rate', requireAuth, async (req: Request, res: Response) => {
  const { rating, comment } = req.body;
  if (!rating || rating < 1 || rating > 5) {
    res.status(400).json({ message: 'Rating must be between 1 and 5' });
    return;
  }

  const { rows } = await pool.query(
    `UPDATE rides SET rating = $1, rating_comment = $2
     WHERE id = $3 AND user_id = $4 AND status = 'completed'
     RETURNING driver_id`,
    [rating, comment || null, req.params.id, req.userId]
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

// GET /rides/history
router.get('/', requireAuth, async (req: Request, res: Response) => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = 20;
  const offset = (page - 1) * limit;

  const { rows: countRows } = await pool.query(
    'SELECT COUNT(*) FROM rides WHERE user_id = $1',
    [req.userId]
  );
  const total = parseInt(countRows[0].count);

  const { rows } = await pool.query(
    `SELECT r.*, d.first_name as d_first_name, d.last_name as d_last_name, d.phone as d_phone,
       d.avatar_url as d_avatar_url, d.rating as d_rating, d.total_rides as d_total_rides,
       d.vehicle_make, d.vehicle_model, d.vehicle_color, d.license_plate,
       pm.id as pm_id, pm.type as pm_type, pm.label as pm_label, pm.last4 as pm_last4, pm.is_default as pm_is_default
     FROM rides r
     LEFT JOIN drivers d ON r.driver_id = d.id
     LEFT JOIN payment_methods pm ON r.payment_method_id = pm.id
     WHERE r.user_id = $1
     ORDER BY r.created_at DESC
     LIMIT $2 OFFSET $3`,
    [req.userId, limit, offset]
  );

  res.json({
    rides: rows.map(formatRide),
    total,
    page,
  });
});

async function getRideWithDetails(rideId: string) {
  const { rows } = await pool.query(
    `SELECT r.*, r.user_id as _user_id,
       d.first_name as d_first_name, d.last_name as d_last_name, d.phone as d_phone,
       d.avatar_url as d_avatar_url, d.rating as d_rating, d.total_rides as d_total_rides,
       d.vehicle_make, d.vehicle_model, d.vehicle_color, d.license_plate,
       pm.id as pm_id, pm.type as pm_type, pm.label as pm_label, pm.last4 as pm_last4, pm.is_default as pm_is_default
     FROM rides r
     LEFT JOIN drivers d ON r.driver_id = d.id
     LEFT JOIN payment_methods pm ON r.payment_method_id = pm.id
     WHERE r.id = $1`,
    [rideId]
  );
  if (!rows.length) return null;
  const ride = formatRide(rows[0]);
  (ride as any)._userId = rows[0]._user_id;
  return ride;
}

function formatRide(row: any) {
  return {
    id: row.id,
    pickup: {
      latitude: parseFloat(row.pickup_lat),
      longitude: parseFloat(row.pickup_lng),
      address: row.pickup_address,
      name: row.pickup_name || undefined,
    },
    dropoff: {
      latitude: parseFloat(row.dropoff_lat),
      longitude: parseFloat(row.dropoff_lng),
      address: row.dropoff_address,
      name: row.dropoff_name || undefined,
    },
    vehicleType: row.vehicle_type,
    status: row.status,
    driver: row.d_first_name ? {
      id: row.driver_id,
      firstName: row.d_first_name,
      lastName: row.d_last_name,
      phone: row.d_phone,
      avatarUrl: row.d_avatar_url || undefined,
      rating: parseFloat(row.d_rating),
      totalRides: row.d_total_rides,
      vehicleMake: row.vehicle_make,
      vehicleModel: row.vehicle_model,
      vehicleColor: row.vehicle_color,
      licensePlate: row.license_plate,
    } : undefined,
    fare: parseFloat(row.fare),
    currency: row.currency,
    distance: parseFloat(row.distance),
    duration: row.duration,
    createdAt: row.created_at,
    completedAt: row.completed_at || undefined,
    rating: row.rating || undefined,
    paymentMethod: row.pm_id ? {
      id: row.pm_id,
      type: row.pm_type,
      label: row.pm_label,
      last4: row.pm_last4 || undefined,
      isDefault: row.pm_is_default,
    } : { id: 'cash', type: 'cash', label: 'Cash', isDefault: true },
  };
}

export default router;
