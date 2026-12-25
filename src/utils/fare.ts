const BASE_FARE = 3.5;
const PER_KM_RATE = 1.8;
const PER_MIN_RATE = 0.3;
const MINIMUM_FARE = 6.0;

const MULTIPLIERS: Record<string, number> = {
  standard: 1.0,
  comfort: 1.4,
  vip: 2.0,
};

export function calculateFare(distanceKm: number, durationMin: number, vehicleType: string): number {
  const multiplier = MULTIPLIERS[vehicleType] ?? 1.0;
  const fare = (BASE_FARE + distanceKm * PER_KM_RATE + durationMin * PER_MIN_RATE) * multiplier;
  return Math.max(fare, MINIMUM_FARE);
}

export function haversineDistance(
  lat1: number, lng1: number,
  lat2: number, lng2: number
): number {
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function estimateDuration(distanceKm: number): number {
  return Math.round(distanceKm * 2.5);
}
