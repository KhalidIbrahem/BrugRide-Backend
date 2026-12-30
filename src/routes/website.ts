import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { company, config } from '../config';
import { canonicalEmail, containsUrlOrMarkup, isDisposableEmail, isEmail, isPhone, isText } from '../utils/validate';
import { isInExtendedZone, isInPrimaryZone } from '../utils/geofence';
import { TtlCache } from '../utils/cache';
import { isVehicleType } from '../utils/fare';
import { expireStaleSearchingRides, loadRide, rideReference, trackUrl } from '../utils/rideData';
import { notifyCustomerOfBooking, notifyOwnersOfRequest, sendWebsiteMessage } from '../utils/notify';
import { getClientIp, verifyTurnstile } from '../utils/turnstile';

/**
 * What the forms on www.brugride.be send. Nobody signs in on the website, so everything here
 * is checked, limited per connection (see index.ts) and never trusted for more than it says.
 */
const router = Router();

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const PAYMENT: Record<string, string> = { card: 'Pays by card', cash: 'Pays cash', payconiq: 'Pays with Payconiq' };

/**
 * Word-boundary regex helper safe for Unicode letters (belgië, liège, düsseldorf, köln).
 * Avoids substring false positives such as "gent" matching "Regent" or "Argentina".
 */
const wordRe = (terms: string[]) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join('|')})(?![\\p{L}\\p{N}])`, 'iu');

/** Belgian cities, communes, landmarks, hotels, and airports inside the Primary operating zone. */
const BELGIUM_PLACES_RE = wordRe([
  'brugge', 'bruges', 'zeebrugge', 'knokke-heist', 'knokke', 'ostend', 'oostende',
  'damme', 'blankenberge', 'brussels', 'brussel', 'bruxelles', 'zaventem', 'charleroi',
  'ghent', 'gent', 'antwerp', 'antwerpen', 'belgium', 'belgie', 'belgië', 'flanders', 'vlaanderen',
  'kortrijk', 'ieper', 'ypres', 'leuven', 'mechelen', 'liege', 'liège', 'namur',
  'belfry', 'belfort', 'minnewater', 'begijnhof', 'stationsplein', 'rederskaai', 'rozenhoedkaai',
  'dukes', 'casselbergh', 'navarra', 'loppem', 'tillegem',
  'sint-michiels', 'sint-andries', 'sint-kruis', 'assebroek',
  'de haan', 'nieuwpoort', 'roeselare', 'torhout', 'bru', 'crl', 'ost',
]);

/** Cross-border transfer hubs in the Extended zone (valid ONLY when paired with a Belgium endpoint). */
const EXTENDED_HUB_RE = wordRe([
  'lille', 'paris', 'charles de gaulle', 'cdg', 'roissy',
  'amsterdam', 'schiphol', 'dusseldorf', 'düsseldorf', 'dus', 'ams',
  'luxembourg', 'rotterdam', 'eindhoven', 'maastricht',
  'calais', 'dunkirk', 'cologne', 'köln', 'aachen',
]);

// Route-pair matchers for server-side fixed-price verification (remote hubs checked BEFORE short local routes)
const RE_CDG = wordRe(['paris', 'charles de gaulle', 'cdg', 'roissy']);
const RE_DUS = wordRe(['dusseldorf', 'düsseldorf', 'dus']);
const RE_AMS = wordRe(['amsterdam', 'schiphol', 'ams']);
const RE_CRL = wordRe(['charleroi', 'crl']);
const RE_BRU = wordRe(['zaventem', 'brussels airport', 'bru']);
const RE_LILLE = wordRe(['lille']);
const RE_OST = wordRe(['ostend', 'oostende', 'ost']);
const RE_ZEEBRUGGE = wordRe(['zeebrugge', 'rederskaai']);
const RE_ANTWERP = wordRe(['antwerp', 'antwerpen']);
const RE_GHENT = wordRe(['ghent', 'gent']);
const RE_KNOKKE = wordRe(['knokke-heist', 'knokke']);
const RE_BRUGES_BASE = wordRe([
  'brugge', 'bruges', 'dukes', 'casselbergh', 'navarra', 'minnewater',
  'begijnhof', 'belfry', 'belfort', 'rozenhoedkaai', 'stationsplein',
  'sint-michiels', 'sint-andries', 'sint-kruis', 'assebroek',
]);
const RE_STATION = wordRe(['station', 'stationsplein', 'train station']);
const RE_OLD_TOWN = wordRe([
  'old town', 'belfry', 'belfort', 'markt', 'minnewater', 'begijnhof',
  'dukes', 'casselbergh', 'navarra', 'rozenhoedkaai', 'city center', 'city centre', 'historic center', 'historic centre', 'hotels', 'hotel',
]);
const RE_TOUR_HIGHLIGHTS = wordRe(['highlights', 'windmills']);
const RE_TOUR_CASTLES = wordRe(['castles', 'damme']);

const REMOTE_HUB_ROUTES: Array<{
  a: (s: string) => boolean;
  b: (s: string) => boolean;
  prices: readonly number[];
}> = [
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_CDG.test(s), b: (s) => RE_CDG.test(s), prices: [500, 590, 630] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_DUS.test(s), b: (s) => RE_DUS.test(s), prices: [580, 680, 720] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_AMS.test(s), b: (s) => RE_AMS.test(s), prices: [500, 580, 620] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_CRL.test(s), b: (s) => RE_CRL.test(s), prices: [210, 260, 280] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_BRU.test(s) && !RE_CRL.test(s), b: (s) => RE_BRU.test(s) && !RE_CRL.test(s), prices: [180, 220, 240] },
  { a: (s) => RE_KNOKKE.test(s), b: (s) => RE_LILLE.test(s), prices: [225, 270, 295] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_LILLE.test(s), b: (s) => RE_LILLE.test(s), prices: [180, 220, 240] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_OST.test(s), b: (s) => RE_OST.test(s), prices: [80, 95, 110] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_ZEEBRUGGE.test(s), b: (s) => RE_ZEEBRUGGE.test(s), prices: [65, 75, 85] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_ANTWERP.test(s), b: (s) => RE_ANTWERP.test(s), prices: [175, 215] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_GHENT.test(s), b: (s) => RE_GHENT.test(s), prices: [95, 125] },
  { a: (s) => RE_BRUGES_BASE.test(s) && !RE_KNOKKE.test(s), b: (s) => RE_KNOKKE.test(s), prices: [55, 75] },
];

const ANY_REMOTE_HUB = (s: string) =>
  RE_CDG.test(s) || RE_DUS.test(s) || RE_AMS.test(s) || RE_CRL.test(s) ||
  RE_BRU.test(s) || RE_LILLE.test(s) || RE_OST.test(s) || RE_ZEEBRUGGE.test(s) ||
  RE_ANTWERP.test(s) || RE_GHENT.test(s) || RE_KNOKKE.test(s);

/**
 * Verifies that a submitted fixed-rate price matches the exact published sedan/van/vip price
 * for THAT specific route pair or tour — prevents forging e.g. €18 on a €500 Paris CDG transfer.
 */
function isValidFixedPriceForRoute(pickup: string, dropoff: string, price: number): boolean {
  for (const route of REMOTE_HUB_ROUTES) {
    const match = (route.a(pickup) && route.b(dropoff)) || (route.a(dropoff) && route.b(pickup));
    if (match) return route.prices.includes(price);
  }

  // Only consider local Bruges station transfer or sightseeing tours when neither endpoint is a remote hub
  if (ANY_REMOTE_HUB(pickup) || ANY_REMOTE_HUB(dropoff)) return false;

  const isStationOldTown =
    (RE_STATION.test(pickup) && RE_BRUGES_BASE.test(pickup) && RE_OLD_TOWN.test(dropoff)) ||
    (RE_STATION.test(dropoff) && RE_BRUGES_BASE.test(dropoff) && RE_OLD_TOWN.test(pickup));
  if (isStationOldTown) return price === 18 || price === 28;

  const combined = `${pickup} ${dropoff}`;
  if (RE_TOUR_HIGHLIGHTS.test(combined)) return price === 95;
  if (RE_TOUR_CASTLES.test(combined)) return price === 155;

  return false;
}

const BRUGES_CENTER = { lat: '51.2093', lon: '3.2247' };
type PlaceZone = { inPrimary: boolean; inExtended: boolean };
const geocodeCache = new TtlCache<PlaceZone>(500, 10 * 60_000);

async function classifyPlace(text: string): Promise<PlaceZone> {
  if (BELGIUM_PLACES_RE.test(text)) {
    return { inPrimary: true, inExtended: true };
  }
  if (EXTENDED_HUB_RE.test(text)) {
    return { inPrimary: false, inExtended: true };
  }

  const key = text.trim().toLowerCase().slice(0, 120);
  const cached = geocodeCache.get(key);
  if (cached) return cached;

  try {
    // Use soft Bruges bias WITHOUT hard bbox so non-European/UK/African cities resolve to their true countries
    const params = new URLSearchParams({
      q: text.trim().slice(0, 120),
      limit: '3',
      lat: BRUGES_CENTER.lat,
      lon: BRUGES_CENTER.lon,
    });
    const res = await fetch(`${config.geocoderUrl}/api/?${params}`, {
      signal: AbortSignal.timeout(5_000),
      headers: { 'User-Agent': 'BrugRide/1.0' },
    });
    if (!res.ok) return { inPrimary: false, inExtended: false };
    const data: any = await res.json();
    const features: any[] = Array.isArray(data?.features) ? data.features : [];

    let inPrimary = false;
    let inExtended = false;
    for (const f of features) {
      const coords = f?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const lat = Number(coords[1]);
      const lng = Number(coords[0]);
      const cc = typeof f?.properties?.countrycode === 'string' ? f.properties.countrycode.toUpperCase() : '';
      if (isInPrimaryZone(lat, lng) && cc === 'BE') {
        inPrimary = true;
        inExtended = true;
        break;
      }
      if (isInExtendedZone(lat, lng)) {
        inExtended = true;
      }
    }
    const result = { inPrimary, inExtended };
    geocodeCache.set(key, result);
    return result;
  } catch {
    return { inPrimary: false, inExtended: false };
  }
}

const whole = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const blank = (v: unknown) => v === undefined || v === null || v === '';
const optionalText = (v: unknown, max: number) => blank(v) || isText(v, max);
const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Generates a realistic-looking fake booking reference for silent bot/honeypot responses. */
const randomFakeRef = () => `BRUG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

/**
 * Robots fill hidden honeypot fields or submit forms impossibly fast (< 1.5s).
 * Prefers monotonic client `formDurationMs` and ignores negative `Date.now() - formOpenedAt`
 * caused by client clock skew ahead of server time.
 */
function fromRobot(body: Record<string, unknown>): boolean {
  if (clean(body.website) !== '') return true;
  const elapsed = typeof body.formDurationMs === 'number' && Number.isFinite(body.formDurationMs)
    ? body.formDurationMs
    : (typeof body.formOpenedAt === 'number' && Number.isFinite(body.formOpenedAt)
      ? Date.now() - body.formOpenedAt
      : null);
  if (elapsed !== null && elapsed >= 0 && elapsed < 1_500) return true;
  return false;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A ceiling for the whole website, on top of the limit per connection in index.ts: every
 * booking and message emails the owner, so a flood from many connections must not bury the
 * real ones or use up the day's email allowance. Slots are reserved atomically before I/O
 * and released on failure so concurrent bursts cannot race past the cap.
 */
const HOURLY_CEILING = 60;
const accepted: number[] = [];

function reserveCeilingSlot(): number | null {
  const now = Date.now();
  const hourAgo = now - 60 * 60_000;
  while (accepted.length && accepted[0] < hourAgo) accepted.shift();
  if (accepted.length >= HOURLY_CEILING) return null;
  accepted.push(now);
  return now;
}

function releaseCeilingSlot(token: number): void {
  const idx = accepted.lastIndexOf(token);
  if (idx !== -1) accepted.splice(idx, 1);
}

const CEILING_MESSAGE = () =>
  `We are receiving more requests than we can handle online. Please call or WhatsApp BrugRide: ${company.phoneDisplay}.`;

// POST /web/bookings — the booking form on the website. The booking lands in Dispatch like one made in the app.
router.post('/bookings', async (req: Request, res: Response) => {
  const b = req.body ?? {};
  if (fromRobot(b)) {
    res.status(201).json({ reference: randomFakeRef() });
    return;
  }

  const turnstile = await verifyTurnstile(b.turnstileToken, getClientIp(req), 'booking');
  if (!turnstile.ok) {
    res.status(400).json({ message: 'Please complete the human verification check and try again.' });
    return;
  }

  const email = clean(b.email).toLowerCase();
  const problem =
    !isText(b.name, 200) ? 'Enter your name.'
    : !isPhone(b.phone) ? 'Enter a phone number the driver can reach you on.'
    : email && !isEmail(email) ? "That email address doesn't look right."
    : email && isDisposableEmail(email) ? 'Please use a permanent email address rather than a disposable inbox.'
    : !isText(b.pickup, 300) ? 'Enter where you want to be picked up.'
    : !isText(b.dropoff, 300) ? 'Enter where you are going.'
    : containsUrlOrMarkup(b.name) || containsUrlOrMarkup(b.pickup) || containsUrlOrMarkup(b.dropoff)
      ? 'Links and HTML are not allowed in booking details.'
    : typeof b.date !== 'string' || !DATE.test(b.date) || typeof b.time !== 'string' || !TIME.test(b.time) ? 'Choose the pickup date and time.'
    : !blank(b.vehicleType) && !isVehicleType(b.vehicleType) ? 'Unknown vehicle class.'
    : !blank(b.passengers) && !whole(b.passengers, 1, 16) ? 'Enter how many passengers travel.'
    : !blank(b.luggage) && !whole(b.luggage, 0, 30) ? 'Enter how many bags you bring.'
    : !optionalText(b.flightNumber, 60) ? 'The flight or train number is too long.'
    : !blank(b.paymentMethod) && !(typeof b.paymentMethod === 'string' && b.paymentMethod in PAYMENT) ? 'Unknown payment method.'
    : !optionalText(b.notes, 500) ? 'The note is too long (500 characters at most).'
    : !blank(b.quotedPrice) && !(typeof b.quotedPrice === 'number' && Number.isFinite(b.quotedPrice) && b.quotedPrice >= 0 && b.quotedPrice <= 10_000) ? 'The price is not a number.'
    : null;
  if (problem) {
    res.status(400).json({ message: problem });
    return;
  }

  const pickupStr = b.pickup.trim();
  const dropoffStr = b.dropoff.trim();

  // Server-side price integrity: verify fixed prices against the specific published route/tour pair
  const rawPrice = typeof b.quotedPrice === 'number' ? b.quotedPrice : 0;
  let fare = 0;
  let fixedRoute: string | null = null;
  if (b.fixedRate === true) {
    if (isValidFixedPriceForRoute(pickupStr, dropoffStr, rawPrice)) {
      fare = rawPrice;
      fixedRoute = `${pickupStr} → ${dropoffStr}`.slice(0, 100);
    } else {
      // Strip forged/mismatched fixed prices rather than displaying a bogus fixed rate
      fare = 0;
      fixedRoute = null;
    }
  } else {
    if (rawPrice !== 0 && rawPrice < 15) {
      res.status(400).json({ message: 'The minimum taxi fare is €15.' });
      return;
    }
    fare = rawPrice;
  }

  // Exact 2-part service-area geofence:
  // 1) At least ONE endpoint must be in Belgium (Primary zone)
  // 2) BOTH endpoints must be in Belgium or the Extended cross-border transfer zone
  const [pickupZone, dropoffZone] = await Promise.all([
    classifyPlace(pickupStr),
    classifyPlace(dropoffStr),
  ]);
  const hasPrimary = pickupZone.inPrimary || dropoffZone.inPrimary;
  const bothExtended = pickupZone.inExtended && dropoffZone.inExtended;
  if (!hasPrimary || !bothExtended) {
    res.status(400).json({ message: 'BrugRide operates in Bruges and Belgium. Enter a valid pickup and destination in Belgium or our neighbouring airport hubs.' });
    return;
  }

  // The form gives the time as people in Bruges read the clock
  let pickupAt: Date;
  try {
    const { rows } = await pool.query(
      `SELECT (($1::date + $2::time) AT TIME ZONE 'Europe/Brussels') AS at`, [b.date, b.time]
    );
    pickupAt = rows[0].at;
  } catch {
    res.status(400).json({ message: 'Choose the pickup date and time.' });
    return;
  }
  const minutesAhead = (pickupAt.getTime() - Date.now()) / 60_000;
  if (minutesAhead < -30) {
    res.status(400).json({ message: 'That pickup time has passed. Choose a later time.' });
    return;
  }
  if (minutesAhead > 400 * 24 * 60) {
    res.status(400).json({ message: 'Choose a pickup date within the next year.' });
    return;
  }

  await expireStaleSearchingRides();

  const slot = reserveCeilingSlot();
  if (slot === null) {
    res.status(429).json({ message: CEILING_MESSAGE() });
    return;
  }

  const note = [
    whole(b.passengers, 1, 16)
      ? plural(b.passengers, 'passenger', 'passengers') + (whole(b.luggage, 1, 30) ? `, ${plural(b.luggage, 'bag', 'bags')}` : '')
      : '',
    clean(b.flightNumber) ? `Flight or train ${clean(b.flightNumber)}` : '',
    PAYMENT[b.paymentMethod as string] ?? '',
    clean(b.notes),
  ].filter(Boolean).join(' · ');

  const phoneDigits = b.phone.trim().replace(/\D/g, '');
  const canonEmail = email ? canonicalEmail(email) : '';
  const lockKeys = [`web-phone:${phoneDigits}`, ...(canonEmail ? [`web-email:${canonEmail}`] : [])].sort();

  const client = await pool.connect();
  let rideId: string;
  try {
    await client.query('BEGIN');
    for (const key of lockKeys) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    }

    // Cap open unconfirmed website bookings per normalized phone or canonical email at 2
    const { rows: openRows } = await client.query(
      `SELECT COUNT(*)::int AS n FROM rides
       WHERE source = 'web' AND status = 'searching'
         AND (
           regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') = $1
           OR (
             $2 <> '' AND
             CASE
               WHEN split_part(lower(trim(COALESCE(customer_email, ''))), '@', 2) IN ('gmail.com', 'googlemail.com') THEN
                 replace(split_part(split_part(lower(trim(customer_email)), '@', 1), '+', 1), '.', '') || '@gmail.com'
               ELSE lower(trim(COALESCE(customer_email, '')))
             END = $2
           )
         )`,
      [phoneDigits, canonEmail]
    );
    if ((openRows[0]?.n ?? 0) >= 2) {
      await client.query('ROLLBACK');
      releaseCeilingSlot(slot);
      res.status(429).json({
        message: `You already have pending booking requests waiting for confirmation. Please call or WhatsApp BrugRide: ${company.phoneDisplay}.`,
      });
      return;
    }

    const { rows } = await client.query(
      `INSERT INTO rides (source, customer_name, customer_phone, customer_email,
         pickup_address, dropoff_address, vehicle_type, fare, note, fixed_route, pickup_at)
       VALUES ('web',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [b.name.trim(), b.phone.trim(), email || null, pickupStr, dropoffStr,
       isVehicleType(b.vehicleType) ? b.vehicleType : 'sedan', fare, note || null,
       fixedRoute, pickupAt]
    );
    rideId = rows[0].id;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    releaseCeilingSlot(slot);
    throw err;
  } finally {
    client.release();
  }

  const ride = (await loadRide(rideId))!;
  notifyOwnersOfRequest(ride);
  notifyCustomerOfBooking(ride);
  res.status(201).json({ reference: rideReference(ride.id), trackUrl: trackUrl(ride.track_token) });
});

// POST /web/contact — the contact form on the website, passed on to the owners by email
router.post('/contact', async (req: Request, res: Response) => {
  const b = req.body ?? {};
  if (fromRobot(b)) {
    res.json({ ok: true });
    return;
  }

  const turnstile = await verifyTurnstile(b.turnstileToken, getClientIp(req), 'contact');
  if (!turnstile.ok) {
    res.status(400).json({ message: 'Please complete the human verification check and try again.' });
    return;
  }

  const email = clean(b.email).toLowerCase();
  const problem =
    !isText(b.name, 200) ? 'Enter your name.'
    : containsUrlOrMarkup(b.name) ? 'Links and HTML are not allowed in your name.'
    : !isEmail(email) ? 'Enter your email address, so we can answer you.'
    : isDisposableEmail(email) ? 'Please use a permanent email address rather than a disposable inbox.'
    : !blank(b.phone) && !isPhone(b.phone) ? "That phone number doesn't look right."
    : !optionalText(b.subject, 150) ? 'The subject is too long.'
    : !isText(b.message, 3000) ? 'Write your message (3000 characters at most).'
    : null;
  if (problem) {
    res.status(400).json({ message: problem });
    return;
  }

  const sorry = `We couldn't pass on your message. Please call or WhatsApp BrugRide: ${company.phoneDisplay}.`;
  if (!config.ownerEmails.length) {
    res.status(503).json({ message: sorry });
    return;
  }

  const slot = reserveCeilingSlot();
  if (slot === null) {
    res.status(429).json({ message: CEILING_MESSAGE() });
    return;
  }

  try {
    await sendWebsiteMessage({
      name: b.name.trim(), email, phone: clean(b.phone) || undefined,
      subject: clean(b.subject) || undefined, message: b.message.trim(),
    });
    res.json({ ok: true });
  } catch (err) {
    releaseCeilingSlot(slot);
    console.error('Website message could not be sent:', (err as Error).message);
    res.status(502).json({ message: sorry });
  }
});

export default router;
