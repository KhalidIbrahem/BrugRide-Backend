import { haversineDistance } from './fare';

/** Primary Belgium operating zone. */
export const PRIMARY_ZONE = {
  minLat: 49.45,
  maxLat: 51.55,
  minLng: 2.50,
  maxLng: 6.45,
} as const;

/** Extended cross-border transfer zone covering Lille, Paris CDG, AMS Schiphol, and Düsseldorf DUS. */
export const EXTENDED_ZONE = {
  minLat: 48.60,
  maxLat: 53.60,
  minLng: 1.40,
  maxLng: 7.50,
} as const;

export const MIN_TRIP_KM = 0.10;
export const MAX_TRIP_KM = 450;

const isZeroCoord = (lat: number, lng: number) => lat === 0 && lng === 0;

export function isInPrimaryZone(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && !isZeroCoord(lat, lng) &&
    lat >= PRIMARY_ZONE.minLat && lat <= PRIMARY_ZONE.maxLat &&
    lng >= PRIMARY_ZONE.minLng && lng <= PRIMARY_ZONE.maxLng;
}

export function isInExtendedZone(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && !isZeroCoord(lat, lng) &&
    lat >= EXTENDED_ZONE.minLat && lat <= EXTENDED_ZONE.maxLat &&
    lng >= EXTENDED_ZONE.minLng && lng <= EXTENDED_ZONE.maxLng;
}

export type CoordPoint = { lat: number; lng: number };
export type GeofenceResult = { ok: true } | { ok: false; message: string };

/**
 * Validates that a ride is within BrugRide's operating territory:
 * - Rejects (0, 0) / invalid coordinates
 * - Both pickup and dropoff must be inside the Extended transfer zone
 * - At least one endpoint must be inside the Primary Belgium zone
 * - Straight-line distance must be between 0.10 km and 450 km
 */
export function validateRideCoords(pickup: CoordPoint, dropoff: CoordPoint): GeofenceResult {
  if (!Number.isFinite(pickup.lat) || !Number.isFinite(pickup.lng) ||
      !Number.isFinite(dropoff.lat) || !Number.isFinite(dropoff.lng) ||
      isZeroCoord(pickup.lat, pickup.lng) || isZeroCoord(dropoff.lat, dropoff.lng)) {
    return {
      ok: false,
      message: 'Please select a valid pickup and destination in Bruges or Belgium.',
    };
  }

  const bothExtended = isInExtendedZone(pickup.lat, pickup.lng) && isInExtendedZone(dropoff.lat, dropoff.lng);
  const onePrimary = isInPrimaryZone(pickup.lat, pickup.lng) || isInPrimaryZone(dropoff.lat, dropoff.lng);

  if (!bothExtended || !onePrimary) {
    return {
      ok: false,
      message: 'BrugRide serves Bruges and Belgium transfers (including neighbouring international airports). Please select a pickup or destination in Belgium.',
    };
  }

  const distanceKm = haversineDistance(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
  if (distanceKm < MIN_TRIP_KM) {
    return {
      ok: false,
      message: 'Pickup and destination are too close together. Please choose a destination at least 100 metres away.',
    };
  }
  if (distanceKm > MAX_TRIP_KM) {
    return {
      ok: false,
      message: 'This trip exceeds our 450 km online booking limit. BrugRide serves Bruges and Belgium transfers — please call us for custom long-distance trips.',
    };
  }

  return { ok: true };
}
