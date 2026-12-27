import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { company, config } from '../config';
import { isEmail, isPhone, isText } from '../utils/validate';
import { isVehicleType } from '../utils/fare';
import { loadRide, rideReference, trackUrl } from '../utils/rideData';
import { notifyCustomerOfBooking, notifyOwnersOfRequest, sendWebsiteMessage } from '../utils/notify';

/**
 * What the forms on www.brugride.be send. Nobody signs in on the website, so everything here
 * is checked, limited per connection (see index.ts) and never trusted for more than it says.
 */
const router = Router();

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const PAYMENT: Record<string, string> = { card: 'Pays by card', cash: 'Pays cash', payconiq: 'Pays with Payconiq' };

const whole = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const blank = (v: unknown) => v === undefined || v === null || v === '';
const optionalText = (v: unknown, max: number) => blank(v) || isText(v, max);
const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Robots fill in every field. People never see this one, so anything in it means a robot. */
const fromRobot = (body: Record<string, unknown>) => clean(body.website) !== '';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A ceiling for the whole website, on top of the limit per connection in index.ts: every
 * booking and message emails the owner, so a flood from many connections must not bury the
 * real ones or use up the day's email allowance. A new taxi company is far below this.
 */
const HOURLY_CEILING = 60;
const accepted: number[] = [];
const overCeiling = (res: Response) => {
  const hourAgo = Date.now() - 60 * 60_000;
  while (accepted.length && accepted[0] < hourAgo) accepted.shift();
  if (accepted.length < HOURLY_CEILING) return false;
  res.status(429).json({ message: `We are receiving more requests than we can handle online. Please call or WhatsApp BrugRide: ${company.phoneDisplay}.` });
  return true;
};

// POST /web/bookings — the booking form on the website. The booking lands in Dispatch like one made in the app.
router.post('/bookings', async (req: Request, res: Response) => {
  const b = req.body ?? {};
  if (fromRobot(b)) {
    res.status(201).json({ reference: 'BRUG-000000' });
    return;
  }

  const email = clean(b.email).toLowerCase();
  const problem =
    !isText(b.name, 200) ? 'Enter your name.'
    : !isPhone(b.phone) ? 'Enter a phone number the driver can reach you on.'
    : email && !isEmail(email) ? "That email address doesn't look right."
    : !isText(b.pickup, 300) ? 'Enter where you want to be picked up.'
    : !isText(b.dropoff, 300) ? 'Enter where you are going.'
    : typeof b.date !== 'string' || !DATE.test(b.date) || typeof b.time !== 'string' || !TIME.test(b.time) ? 'Choose the pickup date and time.'
    : !blank(b.vehicleType) && !isVehicleType(b.vehicleType) ? 'Unknown vehicle class.'
    : !blank(b.passengers) && !whole(b.passengers, 1, 16) ? 'Enter how many passengers travel.'
    : !blank(b.luggage) && !whole(b.luggage, 0, 30) ? 'Enter how many bags you bring.'
    : !optionalText(b.flightNumber, 60) ? 'The flight or train number is too long.'
    : !blank(b.paymentMethod) && !(typeof b.paymentMethod === 'string' && b.paymentMethod in PAYMENT) ? 'Unknown payment method.'
    : !optionalText(b.notes, 500) ? 'The note is too long (500 characters at most).'
    : !blank(b.quotedPrice) && !(typeof b.quotedPrice === 'number' && b.quotedPrice >= 0 && b.quotedPrice <= 10_000) ? 'The price is not a number.'
    : null;
  if (problem) {
    res.status(400).json({ message: problem });
    return;
  }

  if (overCeiling(res)) return;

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

  const price = typeof b.quotedPrice === 'number' ? b.quotedPrice : 0;
  const note = [
    whole(b.passengers, 1, 16)
      ? plural(b.passengers, 'passenger', 'passengers') + (whole(b.luggage, 1, 30) ? `, ${plural(b.luggage, 'bag', 'bags')}` : '')
      : '',
    clean(b.flightNumber) ? `Flight or train ${clean(b.flightNumber)}` : '',
    PAYMENT[b.paymentMethod as string] ?? '',
    clean(b.notes),
  ].filter(Boolean).join(' · ');

  const { rows } = await pool.query(
    `INSERT INTO rides (source, customer_name, customer_phone, customer_email,
       pickup_address, dropoff_address, vehicle_type, fare, note, fixed_route, pickup_at)
     VALUES ('web',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING id`,
    [b.name.trim(), b.phone.trim(), email || null, b.pickup.trim(), b.dropoff.trim(),
     isVehicleType(b.vehicleType) ? b.vehicleType : 'sedan', price, note || null,
     // The price shown on the website was a fixed rate: keep that visible for the owner and the customer
     b.fixedRate === true && price > 0 ? `${b.pickup.trim()} → ${b.dropoff.trim()}`.slice(0, 100) : null,
     pickupAt]
  );

  accepted.push(Date.now());
  const ride = (await loadRide(rows[0].id))!;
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

  const email = clean(b.email).toLowerCase();
  const problem =
    !isText(b.name, 200) ? 'Enter your name.'
    : !isEmail(email) ? 'Enter your email address, so we can answer you.'
    : !blank(b.phone) && !isPhone(b.phone) ? "That phone number doesn't look right."
    : !optionalText(b.subject, 150) ? 'The subject is too long.'
    : !isText(b.message, 3000) ? 'Write your message (3000 characters at most).'
    : null;
  if (problem) {
    res.status(400).json({ message: problem });
    return;
  }

  if (overCeiling(res)) return;

  const sorry = `We couldn't pass on your message. Please call or WhatsApp BrugRide: ${company.phoneDisplay}.`;
  if (!config.ownerEmails.length) {
    res.status(503).json({ message: sorry });
    return;
  }
  try {
    await sendWebsiteMessage({
      name: b.name.trim(), email, phone: clean(b.phone) || undefined,
      subject: clean(b.subject) || undefined, message: b.message.trim(),
    });
    accepted.push(Date.now());
    res.json({ ok: true });
  } catch (err) {
    console.error('Website message could not be sent:', (err as Error).message);
    res.status(502).json({ message: sorry });
  }
});

export default router;
