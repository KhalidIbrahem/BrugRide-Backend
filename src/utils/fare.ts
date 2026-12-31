import { config } from '../config';
import { TtlCache } from './cache';

const routeCache = new TtlCache<{ km: number; minutes: number }>(500, 5 * 60_000);
const routeGeometryCache = new TtlCache<{ km: number; minutes: number; coordinates: [number, number][] }>(400, 60_000);

/**
 * Tariffs as published on brugride.be: the vehicle classes and metered formula of the
 * fare calculator, and the "Fixed Airport & Intercity Rates" table. Where the two
 * disagree, the fixed-rate table wins.
 */
export type VehicleType = 'sedan' | 'vip' | 'van' | 'eco';

export const VEHICLE_CLASSES: Record<VehicleType, {
  name: string; subtitle: string; passengers: number; luggage: number; baseFare: number; perKm: number;
}> = {
  sedan: { name: 'Standard City Taxi', subtitle: 'Mercedes E-Class / Skoda Superb', passengers: 4, luggage: 3, baseFare: 10, perKm: 2.5 },
  vip: { name: 'VIP Chauffeur Executive', subtitle: 'Mercedes-Benz S-Class / E-Class Exclusive', passengers: 3, luggage: 3, baseFare: 18, perKm: 3.2 },
  van: { name: 'Luxury Minivan 8-Seater', subtitle: 'Mercedes-Benz V-Class / extra luggage', passengers: 8, luggage: 8, baseFare: 16, perKm: 3.4 },
  eco: { name: '100% Eco Electric', subtitle: 'Tesla Model Y / zero emissions', passengers: 4, luggage: 3, baseFare: 12, perKm: 2.6 },
};

export const VEHICLE_TYPES = Object.keys(VEHICLE_CLASSES) as VehicleType[];
export const isVehicleType = (v: unknown): v is VehicleType => VEHICLE_TYPES.includes(v as VehicleType);

export const MINIMUM_FARE = 15;
export const NIGHT_SURCHARGE = 5; // metered rides between 22:00 and 06:00

type Point = { lat: number; lng: number };
type Zone = Point & { radiusKm: number };
type Place = { name: string; address: string } & Point;

const ZONES = {
  bruges: { lat: 51.2087, lng: 3.2244, radiusKm: 9 },
  oldTown: { lat: 51.2087, lng: 3.2244, radiusKm: 1.0 },
  station: { lat: 51.1974, lng: 3.2175, radiusKm: 0.35 },
  zeebrugge: { lat: 51.3353, lng: 3.2086, radiusKm: 2.5 },
  knokke: { lat: 51.3487, lng: 3.2786, radiusKm: 3 },
  ostendAirport: { lat: 51.2003, lng: 2.8739, radiusKm: 2.5 },
  brusselsAirport: { lat: 50.8984, lng: 4.4825, radiusKm: 3.5 },
  charleroiAirport: { lat: 50.4636, lng: 4.4662, radiusKm: 3.5 },
  lille: { lat: 50.639, lng: 3.0757, radiusKm: 2.5 },
  schiphol: { lat: 52.3105, lng: 4.7683, radiusKm: 5 },
  parisCdg: { lat: 49.0069, lng: 2.5711, radiusKm: 5 },
  dusseldorf: { lat: 51.281, lng: 6.763, radiusKm: 4 },
  ghent: { lat: 51.046, lng: 3.717, radiusKm: 3.5 },
  antwerp: { lat: 51.219, lng: 4.411, radiusKm: 3 },
} satisfies Record<string, Zone>;

const PLACES = {
  bruges: { name: 'Bruges city centre', address: 'Markt, 8000 Brugge', lat: 51.2082, lng: 3.2243 },
  station: { name: 'Bruges train station', address: 'Stationsplein, 8200 Brugge', lat: 51.1974, lng: 3.2175 },
  zeebrugge: { name: 'Zeebrugge Cruise Port Terminal', address: 'Rederskaai 60, 8380 Brugge', lat: 51.3353, lng: 3.2086 },
  knokke: { name: 'Knokke-Heist (Casino)', address: 'Zeedijk-Albertstrand 509, 8300 Knokke-Heist', lat: 51.3487, lng: 3.2786 },
  ostendAirport: { name: 'Ostend-Bruges Airport (OST)', address: 'Nieuwpoortsesteenweg, 8400 Oostende', lat: 51.2003, lng: 2.8739 },
  brusselsAirport: { name: 'Brussels Airport Zaventem (BRU)', address: 'Brussels Airport, 1930 Zaventem', lat: 50.8984, lng: 4.4825 },
  charleroiAirport: { name: 'Brussels South Charleroi Airport (CRL)', address: 'Rue des Frères Wright 8, 6041 Charleroi', lat: 50.4636, lng: 4.4662 },
  lille: { name: 'Lille Europe Station (Eurostar / TGV)', address: 'Avenue Le Corbusier, 59777 Lille, France', lat: 50.639, lng: 3.0757 },
  schiphol: { name: 'Amsterdam Airport Schiphol (AMS)', address: 'Schiphol, Netherlands', lat: 52.3105, lng: 4.7683 },
  parisCdg: { name: 'Paris Charles de Gaulle Airport (CDG)', address: 'Roissy-en-France, France', lat: 49.0069, lng: 2.5711 },
  dusseldorf: { name: 'Düsseldorf Airport (DUS)', address: 'Flughafenstraße, 40474 Düsseldorf, Germany', lat: 51.281, lng: 6.763 },
  ghent: { name: 'Ghent centre / Sint-Pieters station', address: 'Koningin Mathildeplein, 9000 Gent', lat: 51.0349, lng: 3.7103 },
  antwerp: { name: 'Antwerp Central / historic centre', address: 'Koningin Astridplein 27, 2018 Antwerpen', lat: 51.216, lng: 4.4211 },
} satisfies Record<string, Place>;

type FixedRoute = {
  id: string;
  label: string;
  a: keyof typeof ZONES;
  b: keyof typeof ZONES;
  from: keyof typeof PLACES;
  to: keyof typeof PLACES;
  km: number;
  minutes: number;
  /** vip is only set where the website's calculator gives one */
  prices: { sedan: number; van: number; vip?: number };
};

// Checked in this order, so the short station route comes before the wide Bruges zone.
const FIXED_ROUTES: FixedRoute[] = [
  { id: 'station-oldtown', label: 'Bruges station ↔ old town', a: 'station', b: 'oldTown', from: 'station', to: 'bruges', km: 2.5, minutes: 8, prices: { sedan: 18, van: 28 } },
  { id: 'bruges-bru', label: 'Bruges ↔ Brussels Airport (BRU)', a: 'bruges', b: 'brusselsAirport', from: 'bruges', to: 'brusselsAirport', km: 110, minutes: 75, prices: { sedan: 180, van: 220, vip: 240 } },
  { id: 'bruges-crl', label: 'Bruges ↔ Charleroi Airport (CRL)', a: 'bruges', b: 'charleroiAirport', from: 'bruges', to: 'charleroiAirport', km: 155, minutes: 100, prices: { sedan: 210, van: 260, vip: 280 } },
  { id: 'bruges-ost', label: 'Bruges ↔ Ostend-Bruges Airport (OST)', a: 'bruges', b: 'ostendAirport', from: 'bruges', to: 'ostendAirport', km: 32, minutes: 30, prices: { sedan: 80, van: 95, vip: 110 } },
  { id: 'bruges-zeebrugge', label: 'Bruges ↔ Zeebrugge Cruise Port', a: 'bruges', b: 'zeebrugge', from: 'bruges', to: 'zeebrugge', km: 17, minutes: 20, prices: { sedan: 65, van: 75, vip: 85 } },
  { id: 'bruges-lille', label: 'Bruges ↔ Lille Europe (Eurostar / TGV)', a: 'bruges', b: 'lille', from: 'bruges', to: 'lille', km: 75, minutes: 55, prices: { sedan: 180, van: 220, vip: 240 } },
  { id: 'knokke-lille', label: 'Knokke-Heist ↔ Lille Europe (Eurostar / TGV)', a: 'knokke', b: 'lille', from: 'knokke', to: 'lille', km: 95, minutes: 70, prices: { sedan: 225, van: 270, vip: 295 } },
  { id: 'bruges-ams', label: 'Bruges ↔ Amsterdam Schiphol (AMS)', a: 'bruges', b: 'schiphol', from: 'bruges', to: 'schiphol', km: 245, minutes: 165, prices: { sedan: 500, van: 580, vip: 620 } },
  { id: 'bruges-cdg', label: 'Bruges ↔ Paris Charles de Gaulle (CDG)', a: 'bruges', b: 'parisCdg', from: 'bruges', to: 'parisCdg', km: 290, minutes: 185, prices: { sedan: 500, van: 590, vip: 630 } },
  { id: 'bruges-dus', label: 'Bruges ↔ Düsseldorf Airport (DUS)', a: 'bruges', b: 'dusseldorf', from: 'bruges', to: 'dusseldorf', km: 310, minutes: 195, prices: { sedan: 580, van: 680, vip: 720 } },
  { id: 'bruges-ghent', label: 'Bruges ↔ Ghent', a: 'bruges', b: 'ghent', from: 'bruges', to: 'ghent', km: 48, minutes: 40, prices: { sedan: 95, van: 125 } },
  { id: 'bruges-antwerp', label: 'Bruges ↔ Antwerp', a: 'bruges', b: 'antwerp', from: 'bruges', to: 'antwerp', km: 95, minutes: 70, prices: { sedan: 175, van: 215 } },
  { id: 'bruges-knokke', label: 'Bruges ↔ Knokke-Heist', a: 'bruges', b: 'knokke', from: 'bruges', to: 'knokke', km: 22, minutes: 25, prices: { sedan: 55, van: 75 } },
];

export function haversineDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const inZone = (p: Point, zone: Zone) => haversineDistance(p.lat, p.lng, zone.lat, zone.lng) <= zone.radiusKm;

function matchFixedRoute(pickup: Point, dropoff: Point): FixedRoute | null {
  return FIXED_ROUTES.find((r) => {
    const a = ZONES[r.a];
    const b = ZONES[r.b];
    return (inZone(pickup, a) && inZone(dropoff, b)) || (inZone(pickup, b) && inZone(dropoff, a));
  }) ?? null;
}

/** Night rate applies between 22:00 and 06:00, Belgian time. */
export function isNight(at = new Date()): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Brussels' }).format(at));
  return hour >= 22 || hour < 6;
}

/** Driving distance and time by road; falls back to a straight-line estimate when the route service is down. */
async function roadRoute(pickup: Point, dropoff: Point): Promise<{ km: number; minutes: number }> {
  const cacheKey = `${pickup.lat.toFixed(4)},${pickup.lng.toFixed(4)}->${dropoff.lat.toFixed(4)},${dropoff.lng.toFixed(4)}`;
  const cached = routeCache.get(cacheKey);
  if (cached) return cached;

  try {
    const url = `${config.routerUrl}/route/v1/driving/${pickup.lng},${pickup.lat};${dropoff.lng},${dropoff.lat}?overview=false`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'BrugRide/1.0' } });
    const route = res.ok ? (await res.json() as any)?.routes?.[0] : null;
    if (route && Number.isFinite(route.distance) && Number.isFinite(route.duration)) {
      const result = { km: route.distance / 1000, minutes: Math.max(1, Math.round(route.duration / 60)) };
      routeCache.set(cacheKey, result);
      return result;
    }
  } catch {
    // fall through to the estimate
  }
  const km = haversineDistance(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) * 1.3;
  return { km, minutes: Math.round(1.5 * km + 5) };
}

/**
 * Driving route with road polyline geometry (`[lat, lng][]` for Leaflet) plus live ETA & km.
 * Cached for 60s at 4-decimal precision (~11m) to keep live tracking snappy without hammering OSRM.
 */
export async function roadRouteWithGeometry(
  from: Point,
  to: Point
): Promise<{ km: number; minutes: number; coordinates: [number, number][] }> {
  const cacheKey = `${from.lat.toFixed(4)},${from.lng.toFixed(4)}->${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const cached = routeGeometryCache.get(cacheKey);
  if (cached) return cached;

  try {
    const url = `${config.routerUrl}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=simplified&geometries=geojson`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4500), headers: { 'User-Agent': 'BrugRide/1.0' } });
    const route = res.ok ? (await res.json() as any)?.routes?.[0] : null;
    const rawCoords: unknown = route?.geometry?.coordinates;
    if (route && Number.isFinite(route.distance) && Number.isFinite(route.duration) && Array.isArray(rawCoords) && rawCoords.length >= 2) {
      const coordinates: [number, number][] = [];
      for (const pair of rawCoords) {
        if (Array.isArray(pair) && pair.length >= 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1])) {
          // GeoJSON uses [lng, lat]; convert to [lat, lng] for Leaflet
          coordinates.push([pair[1], pair[0]]);
        }
      }
      if (coordinates.length >= 2) {
        const result = {
          km: Math.round((route.distance / 1000) * 10) / 10,
          minutes: Math.max(1, Math.round(route.duration / 60)),
          coordinates,
        };
        routeGeometryCache.set(cacheKey, result);
        return result;
      }
    }
  } catch {
    // Fall back to direct line estimate when OSRM is temporarily unavailable
  }

  const straightKm = haversineDistance(from.lat, from.lng, to.lat, to.lng);
  const km = Math.round(straightKm * 1.3 * 10) / 10;
  return {
    km,
    minutes: Math.max(1, Math.round(1.5 * km + 2)),
    coordinates: [[from.lat, from.lng], [to.lat, to.lng]],
  };
}

const meteredFare = (type: VehicleType, km: number, night: boolean) => {
  const c = VEHICLE_CLASSES[type];
  return Math.max(MINIMUM_FARE, Math.round(c.baseFare + km * c.perKm + (night ? NIGHT_SURCHARGE : 0)));
};

export type Quote = {
  distance: number;
  duration: number;
  /** Name of the fixed-rate route, when one applies to this trip. */
  fixedRoute: string | null;
  /** True when the night rate is part of the metered fares. */
  night: boolean;
  fares: Record<VehicleType, number>;
  /** Which classes have a fixed price on this trip; the others are metered estimates. */
  fixed: Record<VehicleType, boolean>;
};

export async function quote(pickup: Point, dropoff: Point, at = new Date()): Promise<Quote> {
  const route = await roadRoute(pickup, dropoff);
  const fixedRoute = matchFixedRoute(pickup, dropoff);
  const night = isNight(at);
  const fares = {} as Record<VehicleType, number>;
  const fixed = {} as Record<VehicleType, boolean>;
  for (const type of VEHICLE_TYPES) {
    // The website prices the electric class like the standard taxi on fixed routes.
    const price = fixedRoute?.prices[type === 'eco' ? 'sedan' : type];
    fixed[type] = price !== undefined;
    fares[type] = price ?? meteredFare(type, route.km, night);
  }
  return {
    distance: Math.round(route.km * 10) / 10,
    duration: route.minutes,
    fixedRoute: fixedRoute?.label ?? null,
    night: night && VEHICLE_TYPES.some((t) => !fixed[t]),
    fares,
    fixed,
  };
}

/** What the app shows on its rates page. */
export function publishedRates() {
  return {
    currency: 'EUR',
    minimumFare: MINIMUM_FARE,
    nightSurcharge: NIGHT_SURCHARGE,
    vehicles: VEHICLE_TYPES.map((type) => ({ type, ...VEHICLE_CLASSES[type] })),
    fixedRoutes: FIXED_ROUTES.map((r) => ({
      id: r.id,
      label: r.label,
      km: r.km,
      minutes: r.minutes,
      prices: r.prices,
      from: toLocation(PLACES[r.from]),
      to: toLocation(PLACES[r.to]),
    })),
  };
}

const toLocation = (p: Place) => ({ name: p.name, address: p.address, latitude: p.lat, longitude: p.lng });
