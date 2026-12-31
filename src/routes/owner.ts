import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth, requireOwner } from '../middleware/auth';
import { config, isOwnerEmail } from '../config';
import { canonicalEmail, isCoord, isEmail, isPhone, isText, isUuid } from '../utils/validate';
import { isVehicleType, quote } from '../utils/fare';
import { isInExtendedZone } from '../utils/geofence';
import { RIDE_SELECT, buildLiveRideState, expireStaleSearchingRides, formatOwnerRide, loadRide, recordCompletion, vehicleLabel } from '../utils/rideData';
import { notifyCustomerOfArrival, notifyCustomerOfCancellation, notifyCustomerOfDriver, notifyDriverOfAssignment } from '../utils/notify';
import { getWhatsAppStatus, sendWhatsAppToOwners } from '../utils/whatsapp';

/**
 * The owner's side of BrugRide: register drivers at any moment, take bookings by phone,
 * and decide who drives each ride. Every choice is recorded and shown to the customer.
 */
const router = Router();
router.use(requireAuth, requireOwner);

router.param('id', (_req, res, next, id) => {
  if (isUuid(id)) next();
  else res.status(404).json({ message: 'Not found' });
});

const ACTIVE = ['driver_assigned', 'driver_arriving', 'in_progress'];
const OPEN = ['searching', ...ACTIVE];

// ---------------------------------------------------------------- drivers

function formatDriver(row: any) {
  const updatedMs = row.location_updated_at ? new Date(row.location_updated_at).getTime() : 0;
  const fresh = updatedMs > 0 && Date.now() - updatedMs <= 10 * 60_000;
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone,
    email: row.email || undefined,
    vehicleMake: row.vehicle_make,
    vehicleModel: row.vehicle_model,
    vehicleColor: row.vehicle_color,
    licensePlate: row.license_plate,
    vehicleType: row.vehicle_type,
    permitNumber: row.permit_number || undefined,
    isOwner: row.is_owner,
    isActive: row.is_active,
    rating: parseFloat(row.rating),
    totalRides: row.total_rides,
    activeRides: row.active_rides ?? 0,
    gpsLive: fresh,
    location: fresh && row.current_lat != null && row.current_lng != null ? {
      latitude: parseFloat(row.current_lat),
      longitude: parseFloat(row.current_lng),
      heading: row.current_heading != null ? parseFloat(row.current_heading) : undefined,
      updatedAt: new Date(updatedMs).toISOString(),
    } : undefined,
  };
}

const DRIVER_SELECT = `
  SELECT d.*, (
    SELECT COUNT(*)::int FROM rides r WHERE r.driver_id = d.id AND r.status = ANY('{${ACTIVE.join(',')}}')
  ) AS active_rides
  FROM drivers d`;

/** Sample drivers exist only in demo mode; in real use the owner never sees them. */
const visibleDriver = 'AND (NOT d.is_demo OR $2::boolean)';

async function loadDriver(id: string) {
  const { rows } = await pool.query(`${DRIVER_SELECT} WHERE d.id = $1 ${visibleDriver}`, [id, config.demoRides]);
  return rows[0] ?? null;
}

type DriverInput = { values: Record<string, unknown> } | { error: string };

/** Reads the driver form. With `partial`, only the fields that were sent are checked. */
function readDriver(body: any, partial: boolean): DriverInput {
  const values: Record<string, unknown> = {};
  const optionalText = (key: string, column: string, max: number) => {
    if (body[key] === undefined) return true;
    if (typeof body[key] !== 'string' || body[key].length > max) return false;
    values[column] = body[key].trim();
    return true;
  };

  if (body.name !== undefined || !partial) {
    if (!isText(body.name, 200)) return { error: "Enter the driver's name." };
    const [first, ...rest] = body.name.trim().split(/\s+/);
    values.first_name = first;
    values.last_name = rest.join(' ');
  }
  if (body.phone !== undefined || !partial) {
    if (!isPhone(body.phone)) {
      return { error: "Enter the driver's phone number." };
    }
    values.phone = body.phone.trim();
  }
  if (body.email !== undefined) {
    if (typeof body.email !== 'string' || body.email.length > 254) {
      return { error: "Check the driver's email address." };
    }
    const trimmedEmail = body.email.trim().toLowerCase();
    if (trimmedEmail && !isEmail(trimmedEmail)) {
      return { error: "Check the driver's email address." };
    }
    values.email = trimmedEmail || null;
  }
  if (!optionalText('vehicleMake', 'vehicle_make', 100) || !optionalText('vehicleModel', 'vehicle_model', 100) ||
      !optionalText('vehicleColor', 'vehicle_color', 50) || !optionalText('licensePlate', 'license_plate', 20) ||
      !optionalText('permitNumber', 'permit_number', 50)) {
    return { error: 'Please check the car details.' };
  }
  if (typeof values.license_plate === 'string') values.license_plate = values.license_plate.toUpperCase();
  if (values.permit_number === '') values.permit_number = null;
  if (body.vehicleType !== undefined) {
    if (!isVehicleType(body.vehicleType)) return { error: 'Unknown vehicle class.' };
    values.vehicle_type = body.vehicleType;
  }
  if (partial && body.isActive !== undefined) {
    if (typeof body.isActive !== 'boolean') return { error: 'isActive must be true or false.' };
    values.is_active = body.isActive;
  }
  return { values };
}

const plateTaken = (err: any) => err?.code === '23505' && String(err.constraint).includes('plate');
const emailTaken = (err: any) => err?.code === '23505' && String(err.constraint).includes('email');

// GET /owner/drivers
router.get('/drivers', async (_req: Request, res: Response) => {
  const { rows } = await pool.query(
    `${DRIVER_SELECT} WHERE (NOT d.is_demo OR $1::boolean)
     ORDER BY d.is_active DESC, d.is_owner DESC, d.first_name, d.last_name`,
    [config.demoRides]
  );
  res.json(rows.map(formatDriver));
});

// POST /owner/drivers — register a driver
router.post('/drivers', async (req: Request, res: Response) => {
  const input = readDriver(req.body ?? {}, false);
  if ('error' in input) {
    res.status(400).json({ message: input.error });
    return;
  }
  const columns = Object.keys(input.values);
  try {
    const { rows } = await pool.query(
      `INSERT INTO drivers (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(input.values)
    );
    res.status(201).json(formatDriver(await loadDriver(rows[0].id)));
  } catch (err) {
    if (plateTaken(err)) {
      res.status(409).json({ message: 'Another driver already has this number plate.' });
      return;
    }
    if (emailTaken(err)) {
      res.status(409).json({ message: 'Another driver already uses this login email.' });
      return;
    }
    throw err;
  }
});

// PATCH /owner/drivers/:id
router.patch('/drivers/:id', async (req: Request, res: Response) => {
  const driver = await loadDriver(req.params.id as string);
  if (!driver || driver.is_demo) {
    res.status(404).json({ message: 'Driver not found' });
    return;
  }
  const input = readDriver(req.body ?? {}, true);
  if ('error' in input) {
    res.status(400).json({ message: input.error });
    return;
  }
  const columns = Object.keys(input.values);
  if (!columns.length) {
    res.status(400).json({ message: 'Nothing to change' });
    return;
  }
  if (input.values.is_active === false && driver.active_rides > 0) {
    res.status(409).json({ message: 'This driver still has a ride. Give it to another driver first.' });
    return;
  }
  try {
    await pool.query(
      `UPDATE drivers SET ${columns.map((c, i) => `${c} = $${i + 1}`).join(', ')} WHERE id = $${columns.length + 1}`,
      [...Object.values(input.values), driver.id]
    );
    res.json(formatDriver(await loadDriver(driver.id)));
  } catch (err) {
    if (plateTaken(err)) {
      res.status(409).json({ message: 'Another driver already has this number plate.' });
      return;
    }
    if (emailTaken(err)) {
      res.status(409).json({ message: 'Another driver already uses this login email.' });
      return;
    }
    throw err;
  }
});

// POST /owner/drivers/:id/location — update live GPS for a registered driver (e.g. owner driving)
router.post('/drivers/:id/location', async (req: Request, res: Response) => {
  const driver = await loadDriver(req.params.id as string);
  if (!driver || driver.is_demo) {
    res.status(404).json({ message: 'Driver not found' });
    return;
  }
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
    [lat, lng, safeHeading, safeSpeed, driver.id]
  );
  res.json({ ok: true, updatedAt: rows[0]?.location_updated_at ?? new Date().toISOString() });
});

// GET /owner/whatsapp/status & POST /owner/whatsapp/test
router.get('/whatsapp/status', (_req: Request, res: Response) => {
  res.json(getWhatsAppStatus());
});

router.post('/whatsapp/test', async (_req: Request, res: Response) => {
  const status = getWhatsAppStatus();
  if (!status.configured) {
    res.status(400).json({
      message: 'WhatsApp API is not configured yet. Add Meta WhatsApp Cloud API or Twilio keys + WHATSAPP_OWNER_TO in Render.',
    });
    return;
  }
  const result = await sendWhatsAppToOwners(
    `🚕 *BrugRide WhatsApp Dispatch Alerts Active!*\nNew taxi orders from mobile & brugride.be will arrive here right away.\n👉 ${config.publicUrl}`
  );
  res.json(result);
});

// DELETE /owner/drivers/:id — a driver who has driven stays on record, switched off
router.delete('/drivers/:id', async (req: Request, res: Response) => {
  const driver = await loadDriver(req.params.id as string);
  if (!driver || driver.is_demo) {
    res.status(404).json({ message: 'Driver not found' });
    return;
  }
  if (driver.is_owner) {
    res.status(400).json({ message: 'The owner cannot be removed.' });
    return;
  }
  if (driver.active_rides > 0) {
    res.status(409).json({ message: 'This driver still has a ride. Give it to another driver first.' });
    return;
  }
  const { rowCount: hasRides } = await pool.query('SELECT 1 FROM rides WHERE driver_id = $1 LIMIT 1', [driver.id]);
  if (hasRides) {
    await pool.query('UPDATE drivers SET is_active = false WHERE id = $1', [driver.id]);
    res.json({ removed: 'deactivated' });
    return;
  }
  await pool.query('DELETE FROM drivers WHERE id = $1', [driver.id]);
  res.json({ removed: 'deleted' });
});

// ------------------------------------------------------------------ rides

// GET /owner/summary — fast lightweight count for global Dispatch badge and chime alerts
router.get('/summary', async (_req: Request, res: Response) => {
  await expireStaleSearchingRides();
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE r.status = 'searching')::int AS waiting_count,
       COUNT(*) FILTER (WHERE r.status = ANY($1))::int AS active_count,
       MAX(r.created_at) FILTER (WHERE r.status = 'searching') AS latest_waiting_at
     FROM rides r
     LEFT JOIN drivers d ON r.driver_id = d.id
     WHERE r.status = ANY($2) AND (d.is_demo IS NOT TRUE OR $3::boolean)`,
    [ACTIVE, OPEN, config.demoRides]
  );
  res.json({
    waitingCount: rows[0]?.waiting_count ?? 0,
    activeCount: rows[0]?.active_count ?? 0,
    latestWaitingAt: rows[0]?.latest_waiting_at ?? null,
  });
});

// GET /owner/rides?scope=open|recent
router.get('/rides', async (req: Request, res: Response) => {
  await expireStaleSearchingRides();
  const recent = req.query.scope === 'recent';
  // For open rides: urgent "now" requests appear at the very top (newest first), followed by
  // future scheduled website bookings (soonest pickup first), then rides already under way.
  const orderBy = recent
    ? 'COALESCE(r.completed_at, r.created_at) DESC'
    : `CASE
         WHEN r.status = 'searching' AND (r.pickup_at IS NULL OR r.pickup_at <= NOW() + INTERVAL '2 hours') THEN 0
         WHEN r.status = 'searching' THEN 1
         ELSE 2
       END ASC,
       CASE WHEN r.status = 'searching' AND r.pickup_at > NOW() + INTERVAL '2 hours' THEN r.pickup_at END ASC NULLS LAST,
       r.created_at DESC`;
  const { rows } = await pool.query(
    `${RIDE_SELECT}
     WHERE r.status = ANY($1) AND (d.is_demo IS NOT TRUE OR $2::boolean)
     ORDER BY ${orderBy}
     LIMIT ${recent ? 50 : 100}`,
    [recent ? ['completed', 'cancelled'] : OPEN, config.demoRides]
  );
  res.json({ rides: rows.map(formatOwnerRide) });
});

// GET /owner/rides/:id
router.get('/rides/:id', async (req: Request, res: Response) => {
  const ride = await loadRide(req.params.id as string);
  if (!ride) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }
  res.json(formatOwnerRide(ride));
});

// GET /owner/rides/:id/live — ride + live driver GPS + road route polylines + live ETA
router.get('/rides/:id/live', async (req: Request, res: Response) => {
  const ride = await loadRide(req.params.id as string);
  if (!ride) {
    res.status(404).json({ message: 'Ride not found' });
    return;
  }
  res.json(await buildLiveRideState(ride, 'owner'));
});

class AssignError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Gives a ride to a driver, or hands it from one driver to another. The customer is told
 * straight away: transparency about who is driving is the point of this feature.
 */
async function assignDriver(rideId: string, driverId: string, ownerId: string) {
  const client = await pool.connect();
  let previous: string | undefined;
  try {
    await client.query('BEGIN');
    const { rows: rides } = await client.query('SELECT status, driver_id FROM rides WHERE id = $1 FOR UPDATE', [rideId]);
    if (!rides.length) throw new AssignError(404, 'Ride not found');
    if (!['searching', 'driver_assigned', 'driver_arriving'].includes(rides[0].status)) {
      throw new AssignError(409, 'The driver can no longer be changed for this ride.');
    }
    const { rows: drivers } = await client.query(
      'SELECT * FROM drivers d WHERE d.id = $1 AND d.is_active AND (NOT d.is_demo OR $2::boolean)',
      [driverId, config.demoRides]
    );
    if (!drivers.length) throw new AssignError(400, 'Choose a driver who is registered and active.');
    const driver = drivers[0];

    if (rides[0].driver_id !== driver.id) {
      if (rides[0].driver_id) {
        const { rows: old } = await client.query('SELECT first_name, last_name FROM drivers WHERE id = $1', [rides[0].driver_id]);
        previous = old[0] ? `${old[0].first_name} ${old[0].last_name}`.trim() : undefined;
      }
      // A new driver has not set off yet, whatever the previous one had reached.
      await client.query(`UPDATE rides SET driver_id = $1, status = 'driver_assigned' WHERE id = $2`, [driver.id, rideId]);
      await client.query(
        `INSERT INTO ride_driver_events (ride_id, driver_id, driver_name, vehicle, license_plate, assigned_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [rideId, driver.id, `${driver.first_name} ${driver.last_name}`.trim(), vehicleLabel(driver), driver.license_plate, ownerId]
      );
    }
    await client.query('COMMIT');
    if (rides[0].driver_id === driver.id) return (await loadRide(rideId))!;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const ride = (await loadRide(rideId))!;
  notifyCustomerOfDriver(ride, previous);
  notifyDriverOfAssignment(ride);
  return ride;
}

// POST /owner/rides/:id/assign { driverId }
router.post('/rides/:id/assign', async (req: Request, res: Response) => {
  if (!isUuid(req.body?.driverId)) {
    res.status(400).json({ message: 'Choose a driver.' });
    return;
  }
  try {
    res.json(formatOwnerRide(await assignDriver(req.params.id as string, req.body.driverId, req.userId!)));
  } catch (err) {
    if (!(err instanceof AssignError)) throw err;
    res.status(err.status).json({ message: err.message });
  }
});

/** Which statuses a ride may be in before it moves to the key. */
const MOVES: Record<string, string[]> = {
  driver_arriving: ['driver_assigned'],
  in_progress: ['driver_assigned', 'driver_arriving'],
  completed: ['driver_assigned', 'driver_arriving', 'in_progress'],
  cancelled: ['searching', 'driver_assigned', 'driver_arriving'],
};

// POST /owner/rides/:id/status { status, silent? }
router.post('/rides/:id/status', async (req: Request, res: Response) => {
  const status = req.body?.status;
  const silent = req.body?.silent === true;
  const from = typeof status === 'string' ? MOVES[status] : undefined;
  if (!from) {
    res.status(400).json({ message: 'Unknown status' });
    return;
  }
  const cancelReason = silent ? 'Cancelled as spam' : 'Cancelled by BrugRide';
  const { rows } = await pool.query(
    `UPDATE rides SET status = $1::varchar,
       completed_at = CASE WHEN $1::varchar = 'completed' THEN NOW() ELSE completed_at END,
       cancelled_at = CASE WHEN $1::varchar = 'cancelled' THEN NOW() ELSE cancelled_at END,
       cancelled_by = CASE WHEN $1::varchar = 'cancelled' THEN 'owner' ELSE cancelled_by END,
       cancel_reason = CASE WHEN $1::varchar = 'cancelled' THEN $4::text ELSE cancel_reason END
     WHERE id = $2 AND status = ANY($3::varchar[])
     RETURNING driver_id, user_id`,
    [status, req.params.id, from, cancelReason]
  );
  if (!rows.length) {
    res.status(409).json({ message: "This ride can't take that step now. Refresh and try again." });
    return;
  }
  if (status === 'completed') await recordCompletion(rows[0].driver_id, rows[0].user_id);
  if (status === 'cancelled' && rows[0].driver_id) {
    await pool.query('UPDATE drivers SET is_available = true WHERE id = $1', [rows[0].driver_id]);
  }
  const updated = (await loadRide(req.params.id as string))!;
  if (status === 'driver_arriving') notifyCustomerOfArrival(updated);
  if (status === 'cancelled' && !silent) notifyCustomerOfCancellation(updated);
  res.json(formatOwnerRide(updated));
});

// POST /owner/users/:id/ban — suspend an abusive account AND all non-owner aliases sharing its canonical email
router.post('/users/:id/ban', async (req: Request, res: Response) => {
  const targetId = req.params.id as string;
  const { rows: targetRows } = await pool.query(
    'SELECT id, email, canonical_email FROM users WHERE id = $1',
    [targetId]
  );
  if (!targetRows.length) {
    res.status(404).json({ message: 'User not found' });
    return;
  }
  if (isOwnerEmail(targetRows[0].email)) {
    res.status(400).json({ message: 'Cannot ban a BrugRide owner account.' });
    return;
  }

  const canon = targetRows[0].canonical_email || canonicalEmail(targetRows[0].email);
  const client = await pool.connect();
  let cancelledRides = 0;
  try {
    await client.query('BEGIN');
    const { rows: matchingUsers } = await client.query(
      'SELECT id, email FROM users WHERE id = $1 OR canonical_email = $2 FOR UPDATE',
      [targetId, canon]
    );
    const idsToBan = matchingUsers
      .filter((u) => !isOwnerEmail(u.email))
      .map((u) => u.id as string);

    if (idsToBan.length) {
      await client.query(
        'UPDATE users SET is_banned = true, token_version = token_version + 1 WHERE id = ANY($1::uuid[])',
        [idsToBan]
      );
      await client.query(
        'DELETE FROM push_subscriptions WHERE user_id = ANY($1::uuid[])',
        [idsToBan]
      );
      const { rows: cancelled } = await client.query(
        `UPDATE rides
         SET status = 'cancelled',
             cancel_reason = 'Cancelled as spam',
             cancelled_at = NOW(),
             cancelled_by = 'owner'
         WHERE user_id = ANY($1::uuid[]) AND status = 'searching'
         RETURNING id`,
        [idsToBan]
      );
      cancelledRides = cancelled.length;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  res.json({ banned: true, cancelledRides });
});

// POST /owner/rides — a booking taken by phone
router.post('/rides', async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const email = typeof b.customerEmail === 'string' ? b.customerEmail.trim().toLowerCase() : '';
  const problem =
    !isText(b.customerName, 200) ? "Enter the customer's name."
    : !isPhone(b.customerPhone) ? "Enter the customer's phone number."
    : email && !isEmail(email) ? "The customer's email address doesn't look right."
    : !isText(b.pickupAddress, 300) ? 'Enter where the customer is picked up.'
    : !isText(b.dropoffAddress, 300) ? 'Enter where the customer is going.'
    : b.vehicleType !== undefined && !isVehicleType(b.vehicleType) ? 'Unknown vehicle class.'
    : b.fare !== undefined && b.fare !== null && !(typeof b.fare === 'number' && b.fare >= 0 && b.fare <= 10_000) ? 'The price must be a number.'
    : b.note !== undefined && b.note !== '' && !isText(b.note, 500) ? 'The note is too long.'
    : b.driverId !== undefined && b.driverId !== null && !isUuid(b.driverId) ? 'Choose a registered driver.'
    : null;
  if (problem) {
    res.status(400).json({ message: problem });
    return;
  }

  const vehicleType = b.vehicleType ?? 'sedan';
  const located = isCoord(b.pickupLat, b.pickupLng) && isCoord(b.dropoffLat, b.dropoffLng);
  // With both points known the published tariff applies, unless a price was agreed on the phone.
  const price = located ? await quote({ lat: b.pickupLat, lng: b.pickupLng }, { lat: b.dropoffLat, lng: b.dropoffLng }) : null;
  const agreed = typeof b.fare === 'number';
  const tariff = price?.fares[vehicleType as keyof typeof price.fares];

  const { rows } = await pool.query(
    `INSERT INTO rides (source, customer_name, customer_phone, customer_email,
       pickup_lat, pickup_lng, pickup_address, dropoff_lat, dropoff_lng, dropoff_address,
       vehicle_type, fare, distance, duration, note, fixed_route)
     VALUES ('phone',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING id`,
    [b.customerName.trim(), b.customerPhone.trim(), email || null,
     located ? b.pickupLat : null, located ? b.pickupLng : null, b.pickupAddress.trim(),
     located ? b.dropoffLat : null, located ? b.dropoffLng : null, b.dropoffAddress.trim(),
     vehicleType, agreed ? b.fare : tariff ?? 0, price?.distance ?? 0, price?.duration ?? 0,
     b.note?.trim() || null,
     !agreed && price?.fixed[vehicleType as keyof typeof price.fixed] ? price.fixedRoute : null]
  );

  try {
    const ride = isUuid(b.driverId)
      ? await assignDriver(rows[0].id, b.driverId, req.userId!)
      : (await loadRide(rows[0].id))!;
    res.status(201).json(formatOwnerRide(ride));
  } catch (err) {
    if (!(err instanceof AssignError)) throw err;
    // The booking is saved; only the driver could not be set.
    res.status(201).json({ ...formatOwnerRide((await loadRide(rows[0].id))!), warning: err.message });
  }
});

export default router;
