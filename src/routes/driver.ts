import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth, requireDriver } from '../middleware/auth';
import { isInExtendedZone } from '../utils/geofence';
import { notifyCustomerOfArrival } from '../utils/notify';
import {
  DRIVER_GPS_FRESH_MS,
  RIDE_SELECT,
  buildLiveRideState,
  formatDriverRide,
  loadRide,
  recordCompletion,
} from '../utils/rideData';
import { isCoord, isUuid } from '../utils/validate';

/**
 * Driver Mode endpoints for registered active BrugRide drivers (and owners driving themselves).
 * Strictly scoped to `req.driverId`: drivers only see and update their own assigned rides and GPS.
 */
const router = Router();
router.use(requireAuth, requireDriver);

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Ride not found' });
});

const ACTIVE_STATUSES = ['driver_assigned', 'driver_arriving', 'in_progress'];

const DRIVER_MOVES: Record<string, string[]> = {
  driver_arriving: ['driver_assigned'],
  in_progress: ['driver_assigned', 'driver_arriving'],
  completed: ['driver_assigned', 'driver_arriving', 'in_progress'],
};

// GET /driver/profile
router.get('/profile', async (req: Request, res: Response) => {
  const { rows } = await pool.query('SELECT * FROM drivers WHERE id = $1', [req.driverId]);
  const d = rows[0];
  if (!d) {
    res.status(404).json({ message: 'Driver profile not found' });
    return;
  }
  const updatedMs = d.location_updated_at ? new Date(d.location_updated_at).getTime() : 0;
  const live = updatedMs > 0 && Date.now() - updatedMs <= DRIVER_GPS_FRESH_MS;
  res.json({
    id: d.id,
    firstName: d.first_name,
    lastName: d.last_name,
    phone: d.phone,
    email: d.email || undefined,
    vehicleMake: d.vehicle_make,
    vehicleModel: d.vehicle_model,
    vehicleColor: d.vehicle_color,
    licensePlate: d.license_plate,
    vehicleType: d.vehicle_type,
    isOwner: d.is_owner,
    rating: parseFloat(d.rating),
    totalRides: d.total_rides,
    gpsLive: live,
    location: live && d.current_lat != null && d.current_lng != null ? {
      latitude: parseFloat(d.current_lat),
      longitude: parseFloat(d.current_lng),
      heading: d.current_heading != null ? parseFloat(d.current_heading) : undefined,
      updatedAt: new Date(updatedMs).toISOString(),
    } : null,
  });
});

// POST /driver/location — stream live GPS coordinates for the map
router.post('/location', async (req: Request, res: Response) => {
  const { lat, lng, heading, speed } = req.body ?? {};
  if (!isCoord(lat, lng) || !isInExtendedZone(lat, lng)) {
    res.status(400).json({ message: 'Valid GPS coordinates within BrugRide operating area are required.' });
    return;
  }
  const safeHeading =
    typeof heading === 'number' && Number.isFinite(heading) && heading >= 0 && heading <= 360
      ? Math.round(heading * 10) / 10
      : null;
  const safeSpeed =
    typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 && speed <= 80
      ? Math.round(speed * 100) / 100
      : null;

  const { rows } = await pool.query(
    `UPDATE drivers
     SET current_lat = $1,
         current_lng = $2,
         current_heading = COALESCE($3, current_heading),
         current_speed = $4,
         location_updated_at = NOW()
     WHERE id = $5
     RETURNING location_updated_at`,
    [lat, lng, safeHeading, safeSpeed, req.driverId]
  );

  res.json({ ok: true, updatedAt: rows[0]?.location_updated_at ?? new Date().toISOString() });
});

// GET /driver/rides — active and recent rides assigned specifically to this driver
router.get('/rides', async (req: Request, res: Response) => {
  const { rows } = await pool.query(
    `${RIDE_SELECT}
     WHERE r.driver_id = $1
     ORDER BY (r.status = ANY($2)) DESC, COALESCE(r.pickup_at, r.created_at) DESC
     LIMIT 30`,
    [req.driverId, ACTIVE_STATUSES]
  );
  res.json({ rides: rows.map(formatDriverRide) });
});

// GET /driver/rides/:id/live — live map state for one ride assigned to this driver
router.get('/rides/:id/live', async (req: Request, res: Response) => {
  const ride = await loadRide(req.params.id as string);
  if (!ride || ride.driver_id !== req.driverId) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }
  res.json(await buildLiveRideState(ride, 'driver'));
});

// POST /driver/rides/:id/status — driver progresses their assigned ride
router.post('/rides/:id/status', async (req: Request, res: Response) => {
  const status = req.body?.status;
  const from = typeof status === 'string' ? DRIVER_MOVES[status] : undefined;
  if (!from) {
    res.status(400).json({ message: 'Unknown status' });
    return;
  }

  const { rows } = await pool.query(
    `UPDATE rides SET status = $1::varchar,
       completed_at = CASE WHEN $1::varchar = 'completed' THEN NOW() ELSE completed_at END
     WHERE id = $2 AND driver_id = $3 AND status = ANY($4::varchar[])
     RETURNING driver_id, user_id`,
    [status, req.params.id, req.driverId, from]
  );
  if (!rows.length) {
    res.status(409).json({ message: "This ride can't take that step now. Refresh and try again." });
    return;
  }
  if (status === 'completed') await recordCompletion(rows[0].driver_id, rows[0].user_id);
  const updated = (await loadRide(req.params.id as string))!;
  if (status === 'driver_arriving') notifyCustomerOfArrival(updated);
  res.json(formatDriverRide(updated));
});

export default router;
