import { Router, Request, Response } from 'express';
import { config } from '../config';
import { requireAuth } from '../middleware/auth';
import { TtlCache } from '../utils/cache';
import { isInExtendedZone } from '../utils/geofence';
import { isCoord } from '../utils/validate';

const router = Router();
const BRUGES = { lat: 51.2093, lng: 3.2247 };
const REGION = '1.4,48.6,7.5,53.6'; // Belgium and regional cross-border transfer hubs (incl. Paris CDG, AMS, DUS)

type Place = { id: string; name: string; address: string; latitude: number; longitude: number };

const geoCache = new TtlCache<Place[]>(500, 5 * 60_000);

function toPlace(feature: any): Place {
  const p = feature.properties;
  const street = [p.street || (p.type === 'street' ? p.name : ''), p.housenumber].filter(Boolean).join(' ');
  const town = [p.postcode, p.city || p.county].filter(Boolean).join(' ');
  const address = [street, town].filter(Boolean).join(', ') || p.name || 'Unknown location';
  const [longitude, latitude] = feature.geometry.coordinates;
  return { id: `${p.osm_type}${p.osm_id}`, name: p.name || street || address, address, latitude, longitude };
}

async function geocode(cacheKey: string, path: string): Promise<Place[]> {
  const cached = geoCache.get(cacheKey);
  if (cached) return cached;

  const res = await fetch(`${config.geocoderUrl}${path}`, {
    signal: AbortSignal.timeout(6000),
    headers: { 'User-Agent': 'BrugRide/1.0' },
  });
  if (!res.ok) throw new Error(`Geocoder returned ${res.status}`);
  const body: any = await res.json();
  const seen = new Set<string>();
  const places = (body.features || []).map(toPlace).filter((p: Place) => {
    const key = `${p.name}|${p.address}`;
    return seen.has(key) ? false : seen.add(key);
  });
  geoCache.set(cacheKey, places);
  return places;
}

// GET /geo/search?q=
router.get('/search', requireAuth, async (req: Request, res: Response) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 3) {
    res.json([]);
    return;
  }
  const params = new URLSearchParams({
    q, limit: '8', lat: String(BRUGES.lat), lon: String(BRUGES.lng), bbox: REGION,
  });
  try {
    res.json(await geocode(`s:${q.toLowerCase()}`, `/api/?${params}`));
  } catch (err) {
    console.error('Address search failed:', (err as Error).message);
    res.status(502).json({ message: 'Address search is unavailable. Please try again.' });
  }
});

// GET /geo/reverse?lat=&lng=
router.get('/reverse', requireAuth, async (req: Request, res: Response) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!isCoord(lat, lng)) {
    res.status(400).json({ message: 'lat and lng are required' });
    return;
  }
  const inServiceArea = isInExtendedZone(lat, lng);
  const latKey = lat.toFixed(4);
  const lngKey = lng.toFixed(4);
  try {
    const [place] = await geocode(
      `r:${latKey},${lngKey}`,
      `/reverse?${new URLSearchParams({ lat: latKey, lon: lngKey })}`
    );
    res.json({ address: place ? place.address : null, inServiceArea });
  } catch (err) {
    console.error('Reverse geocoding failed:', (err as Error).message);
    res.status(502).json({ message: 'Could not look up this address.' });
  }
});

export default router;
