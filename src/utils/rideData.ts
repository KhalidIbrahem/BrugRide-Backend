import { pool } from '../db/pool';
import { company, config } from '../config';
import { roadRouteWithGeometry } from './fare';

/** Only expose live driver GPS while the ride is active and the driver pinged within 10 minutes. */
export const DRIVER_GPS_FRESH_MS = 10 * 60_000;
const ACTIVE_STATUSES = new Set(['driver_assigned', 'driver_arriving', 'in_progress']);

/** One ride with its driver, live driver telemetry, payment method, customer and driver history. */
export const RIDE_SELECT = `
  SELECT r.*,
    d.first_name AS d_first_name, d.last_name AS d_last_name, d.phone AS d_phone,
    d.email AS d_email,
    d.avatar_url AS d_avatar_url, d.rating AS d_rating, d.total_rides AS d_total_rides,
    d.vehicle_make, d.vehicle_model, d.vehicle_color, d.license_plate,
    d.permit_number AS d_permit_number, d.is_owner AS d_is_owner,
    d.current_lat AS d_current_lat, d.current_lng AS d_current_lng,
    d.current_heading AS d_current_heading, d.current_speed AS d_current_speed,
    d.location_updated_at AS d_location_updated_at,
    pm.id AS pm_id, pm.type AS pm_type, pm.label AS pm_label, pm.last4 AS pm_last4, pm.is_default AS pm_is_default,
    u.email AS u_email, u.first_name AS u_first_name, u.last_name AS u_last_name, u.phone AS u_phone,
    (SELECT COALESCE(json_agg(json_build_object(
        'driverName', e.driver_name, 'vehicle', e.vehicle, 'licensePlate', e.license_plate, 'at', e.created_at
      ) ORDER BY e.created_at), '[]'::json)
     FROM ride_driver_events e WHERE e.ride_id = r.id) AS driver_events
  FROM rides r
  LEFT JOIN drivers d ON r.driver_id = d.id
  LEFT JOIN payment_methods pm ON r.payment_method_id = pm.id
  LEFT JOIN users u ON r.user_id = u.id`;

export type RideRow = Record<string, any>;

export type DriverLocation = {
  latitude: number;
  longitude: number;
  heading?: number;
  speed?: number;
  updatedAt: string;
};

export async function loadRide(id: string): Promise<RideRow | null> {
  const { rows } = await pool.query(`${RIDE_SELECT} WHERE r.id = $1`, [id]);
  return rows[0] ?? null;
}

export const trackUrl = (token: string) => `${config.publicUrl}/track/${token}`;

/** Short code the customer and the owner can both quote, for example on the phone. */
export const rideReference = (id: string) => `BRUG-${id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;

/** "Mon 28 Dec, 14:30" in Bruges time, or an empty string when no pickup time was given. */
export const pickupTime = (at: unknown) => (at
  ? new Intl.DateTimeFormat('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZone: 'Europe/Brussels',
  }).format(new Date(at as string)).replace(/,/g, '').replace(/ (\d{2}:\d{2})$/, ', $1')
  : '');

export const driverName = (row: RideRow) => `${row.d_first_name ?? ''} ${row.d_last_name ?? ''}`.trim();

/** "Black Mercedes E-Class", or an empty string while the car is not filled in yet. */
export const vehicleLabel = (row: { vehicle_color?: string; vehicle_make?: string; vehicle_model?: string }) =>
  [row.vehicle_color, row.vehicle_make, row.vehicle_model].filter(Boolean).join(' ');

const coord = (v: unknown) => (v === null || v === undefined ? 0 : parseFloat(v as string));
const hasCoords = (lat: unknown, lng: unknown) =>
  lat !== null && lat !== undefined && lng !== null && lng !== undefined && (parseFloat(lat as string) !== 0 || parseFloat(lng as string) !== 0);

/** Live driver GPS coordinates — strictly gated to active rides and fresh (<10 min) pings. */
export function formatDriverLocation(row: RideRow): DriverLocation | undefined {
  if (!ACTIVE_STATUSES.has(row.status)) return undefined;
  if (!hasCoords(row.d_current_lat, row.d_current_lng) || !row.d_location_updated_at) return undefined;
  const updatedMs = new Date(row.d_location_updated_at).getTime();
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > DRIVER_GPS_FRESH_MS) return undefined;
  return {
    latitude: parseFloat(row.d_current_lat),
    longitude: parseFloat(row.d_current_lng),
    heading: row.d_current_heading !== null && row.d_current_heading !== undefined ? parseFloat(row.d_current_heading) : undefined,
    speed: row.d_current_speed !== null && row.d_current_speed !== undefined ? parseFloat(row.d_current_speed) : undefined,
    updatedAt: new Date(updatedMs).toISOString(),
  };
}

function isDriverInfoMasked(row: RideRow): boolean {
  if (row.status === 'cancelled') return true;
  if (row.status === 'completed') {
    const finishedAt = new Date(row.completed_at ?? row.created_at).getTime();
    return Date.now() - finishedAt > 24 * 3600_000;
  }
  return false;
}

function formatDriver(row: RideRow, maskSensitive: boolean) {
  if (!row.d_first_name) return undefined;
  return {
    id: row.driver_id,
    firstName: row.d_first_name,
    lastName: row.d_last_name,
    phone: maskSensitive ? company.phone : row.d_phone,
    avatarUrl: row.d_avatar_url || undefined,
    rating: parseFloat(row.d_rating),
    totalRides: row.d_total_rides,
    vehicleMake: row.vehicle_make,
    vehicleModel: row.vehicle_model,
    vehicleColor: row.vehicle_color,
    licensePlate: row.license_plate,
    permitNumber: maskSensitive ? undefined : (row.d_permit_number || undefined),
    isOwner: row.d_is_owner,
  };
}

/** A ride as its customer sees it. */
export function formatRide(row: RideRow) {
  return {
    id: row.id,
    pickup: {
      latitude: coord(row.pickup_lat),
      longitude: coord(row.pickup_lng),
      address: row.pickup_address,
      name: row.pickup_name || undefined,
    },
    dropoff: {
      latitude: coord(row.dropoff_lat),
      longitude: coord(row.dropoff_lng),
      address: row.dropoff_address,
      name: row.dropoff_name || undefined,
    },
    vehicleType: row.vehicle_type,
    status: row.status,
    driver: formatDriver(row, isDriverInfoMasked(row)),
    driverLocation: formatDriverLocation(row),
    /** Every driver this ride has had, oldest first. More than one means the driver changed. */
    driverHistory: row.driver_events ?? [],
    fare: parseFloat(row.fare),
    currency: row.currency,
    distance: parseFloat(row.distance),
    duration: row.duration,
    fixedRoute: row.fixed_route || undefined,
    note: row.note || undefined,
    /** When the customer wants to be picked up; absent means as soon as possible. */
    pickupAt: row.pickup_at || undefined,
    createdAt: row.created_at,
    completedAt: row.completed_at || undefined,
    rating: row.rating || undefined,
    trackUrl: trackUrl(row.track_token),
    paymentMethod: row.pm_id ? {
      id: row.pm_id,
      type: row.pm_type,
      label: row.pm_label,
      last4: row.pm_last4 || undefined,
      isDefault: row.pm_is_default,
    } : { id: 'cash', type: 'cash', label: 'Pay in the taxi', isDefault: true },
  };
}

export function customerOf(row: RideRow) {
  const accountName = `${row.u_first_name ?? ''} ${row.u_last_name ?? ''}`.trim();
  return {
    name: row.customer_name || accountName || row.u_email || 'Customer',
    phone: row.customer_phone || row.u_phone || undefined,
    email: row.customer_email || row.u_email || undefined,
  };
}

/** A ride as the owner sees it: the customer view plus who booked and how. */
export function formatOwnerRide(row: RideRow) {
  return {
    ...formatRide(row),
    driver: formatDriver(row, false),
    userId: row.user_id || undefined,
    source: row.source as 'app' | 'phone' | 'web',
    reference: rideReference(row.id),
    customer: customerOf(row),
    cancelReason: row.cancel_reason || undefined,
  };
}

/** A ride as the assigned driver sees it: customer name & phone (no customer email). */
export function formatDriverRide(row: RideRow) {
  const c = customerOf(row);
  return {
    ...formatRide(row),
    driver: formatDriver(row, false),
    source: row.source as 'app' | 'phone' | 'web',
    reference: rideReference(row.id),
    customer: { name: c.name, phone: c.phone },
    cancelReason: row.cancel_reason || undefined,
  };
}

/** Builds live Uber-style tracking payload: ride + fresh driver GPS + road route polylines + live ETA. */
export async function buildLiveRideState(row: RideRow, view: 'customer' | 'owner' | 'driver') {
  const ride =
    view === 'owner'
      ? formatOwnerRide(row)
      : view === 'driver'
        ? formatDriverRide(row)
        : formatRide(row);

  const ended = row.status === 'completed' || row.status === 'cancelled';
  if (ended) {
    return {
      ride,
      driverLocation: null,
      tripRoute: null,
      activeRoute: null,
      etaMinutes: null,
      remainingKm: null,
    };
  }

  const driverLocation = formatDriverLocation(row) ?? null;
  const hasPickup = hasCoords(row.pickup_lat, row.pickup_lng);
  const hasDropoff = hasCoords(row.dropoff_lat, row.dropoff_lng);
  const pickupPt = hasPickup ? { lat: coord(row.pickup_lat), lng: coord(row.pickup_lng) } : null;
  const dropoffPt = hasDropoff ? { lat: coord(row.dropoff_lat), lng: coord(row.dropoff_lng) } : null;

  const tripRoutePromise = pickupPt && dropoffPt ? roadRouteWithGeometry(pickupPt, dropoffPt) : Promise.resolve(null);

  let activeLegPromise: Promise<{ km: number; minutes: number; coordinates: [number, number][] } | null> = Promise.resolve(null);
  if (driverLocation) {
    const driverPt = { lat: driverLocation.latitude, lng: driverLocation.longitude };
    if ((row.status === 'driver_assigned' || row.status === 'driver_arriving') && pickupPt) {
      activeLegPromise = roadRouteWithGeometry(driverPt, pickupPt);
    } else if (row.status === 'in_progress' && dropoffPt) {
      activeLegPromise = roadRouteWithGeometry(driverPt, dropoffPt);
    }
  }

  const [tripRoute, activeLeg] = await Promise.all([tripRoutePromise, activeLegPromise]);

  return {
    ride,
    driverLocation,
    tripRoute: tripRoute?.coordinates ?? null,
    activeRoute: activeLeg?.coordinates ?? null,
    etaMinutes: activeLeg?.minutes ?? (row.status === 'in_progress' ? tripRoute?.minutes ?? null : null),
    remainingKm: activeLeg?.km ?? (row.status === 'in_progress' ? tripRoute?.km ?? null : null),
  };
}

/** Count a finished ride for its driver and, when booked in the app, its customer. */
export async function recordCompletion(driverId: string | null, userId: string | null) {
  if (driverId) await pool.query('UPDATE drivers SET is_available = true, total_rides = total_rides + 1 WHERE id = $1', [driverId]);
  if (userId) await pool.query('UPDATE users SET total_rides = total_rides + 1 WHERE id = $1', [userId]);
}

/**
 * Cancels abandoned ASAP app requests that waited too long without a driver, and
 * unassigned scheduled website/phone bookings whose pickup time passed more than 6 hours ago.
 */
export async function expireStaleSearchingRides() {
  await pool.query(
    `UPDATE rides
     SET status = 'cancelled',
         cancel_reason = 'Expired — no driver confirmed in time',
         cancelled_at = NOW(),
         cancelled_by = 'system'
     WHERE status = 'searching'
       AND (
         (source = 'app' AND pickup_at IS NULL AND created_at < NOW() - make_interval(mins => $1))
         OR (source IN ('web', 'phone') AND pickup_at IS NOT NULL AND pickup_at < NOW() - INTERVAL '6 hours')
       )`,
    [config.rideSearchExpiryMinutes]
  );
}
