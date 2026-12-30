import { Router } from 'express';
import { pool } from './db/pool';
import { company } from './config';
import { esc } from './utils/email';
import { VEHICLE_CLASSES, type VehicleType } from './utils/fare';
import { RIDE_SELECT, driverName, pickupTime, vehicleLabel, type RideRow } from './utils/rideData';
import { isUuid } from './utils/validate';

const HEADLINES: Record<string, string> = {
  searching: 'BrugRide is choosing your driver',
  driver_assigned: 'Your driver is confirmed',
  driver_arriving: 'Your driver is on the way',
  in_progress: 'On the way to the destination',
  completed: 'This ride has ended',
  cancelled: 'This ride was cancelled',
};

const time = (at: string | Date) => new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Brussels',
}).format(new Date(at));

/**
 * The public "who is driving me" page. Anyone holding the secret link sees the driver, the car
 * and the number plate, and is told when the driver changes. No sign-in, no customer details.
 */
export function trackPage(): Router {
  const router = Router();

  router.get('/track/:token', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    const token = req.params.token;
    const { rows } = isUuid(token)
      ? await pool.query(
        `${RIDE_SELECT} WHERE r.track_token = $1
           OR r.id IN (SELECT ride_id FROM ride_shares WHERE share_token = $1)
         LIMIT 1`,
        [token]
      )
      : { rows: [] };

    const ride: RideRow | undefined = rows[0];
    const ended = !!ride && ['completed', 'cancelled'].includes(ride.status);
    const now = Date.now();
    // Expire tracking links after 24h post-completion/cancellation, 24h past scheduled pickup,
    // or 48h after creation for unscheduled rides.
    const expired = !!ride && (
      (ended && now - new Date(ride.completed_at ?? ride.cancelled_at ?? ride.created_at).getTime() > 24 * 3600_000) ||
      (ride.pickup_at != null && now - new Date(ride.pickup_at).getTime() > 24 * 3600_000) ||
      (ride.pickup_at == null && now - new Date(ride.created_at).getTime() > 48 * 3600_000)
    );
    if (!ride || expired) {
      res.status(404).type('html').send(page('Link not found', `
        <h1>This link is no longer active</h1>
        <p class="lead">Ride links stop working one day after the ride.</p>
        ${contact()}`));
      return;
    }
    res.type('html').send(page(HEADLINES[ride.status] ?? 'Your BrugRide', rideView(ride), !ended));
  });

  return router;
}

function rideView(ride: RideRow): string {
  const ended = ['completed', 'cancelled'].includes(ride.status);
  const name = driverName(ride);
  const car = vehicleLabel(ride);
  const events: { driverName: string; at: string }[] = ride.driver_events ?? [];
  const previous = events.length > 1 ? events[events.length - 2] : null;
  const latest = events[events.length - 1];
  const fare = Number(ride.fare);

  const changed = previous && latest && !ended ? `
    <div class="notice">
      <b>Your driver changed at ${esc(time(latest.at))}.</b>
      ${esc(previous.driverName)} could not take this ride, so BrugRide asked ${esc(name)} to drive you.
    </div>` : '';

  const driver = !name ? (ride.status === 'searching' ? `
    <div class="card"><p class="muted">Your driver's name, car and number plate appear here as soon as BrugRide confirms them. This page updates by itself.</p></div>` : '')
    : `
    <div class="card">
      <p class="label">Your driver</p>
      <p class="name">${esc(name)}</p>
      ${ride.d_is_owner ? '<p class="badge">Owner of BrugRide</p>' : '<p class="badge">Registered by BrugRide</p>'}
      ${car ? `<p class="car">${esc(car)}</p>` : ''}
      ${ride.license_plate ? `<p class="plate">${esc(ride.license_plate)}</p>` : ''}
      ${ride.d_permit_number ? `<p class="muted">Driver pass ${esc(ride.d_permit_number)}</p>` : ''}
      ${!car && !ride.license_plate ? `<p class="muted">Ask the driver for their name before you get in. Not sure? Call BrugRide.</p>` : ''}
    </div>`;

  return `
    <p class="status status-${esc(ride.status)}">${esc(HEADLINES[ride.status] ?? '')}</p>
    ${changed}
    ${ended ? '' : driver}
    <div class="card">
      ${ride.pickup_at ? `<p class="label">Pickup time</p><p>${esc(pickupTime(ride.pickup_at))}</p>` : ''}
      ${ended ? '' : `
      <p class="label">From</p><p>${esc(ride.pickup_address)}</p>
      <p class="label">To</p><p>${esc(ride.dropoff_address)}</p>`}
      <p class="label">Vehicle</p><p>${esc(VEHICLE_CLASSES[ride.vehicle_type as VehicleType]?.name ?? ride.vehicle_type)}</p>
      ${fare > 0 ? `<p class="label">Price</p><p>€${fare.toFixed(0)}${ride.fixed_route ? ' · fixed rate' : ''}</p>` : ''}
    </div>
    ${ended ? '' : `
    <div class="card tips">
      <p class="label">Before you get in</p>
      <ul>
        <li>Check that the driver's name and the number plate match this page.</li>
        <li>If something is different, do not get in. Call BrugRide.</li>
        <li>In an emergency, call <a href="tel:112">112</a>.</li>
      </ul>
    </div>`}
    ${contact()}`;
}

const contact = () => `
  <div class="actions">
    <a class="button" href="tel:${company.phone}">Call BrugRide ${company.phoneDisplay}</a>
    <a class="button secondary" href="https://wa.me/${company.phone.replace('+', '')}">WhatsApp</a>
  </div>`;

function page(title: string, body: string, refresh = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
${refresh ? '<meta http-equiv="refresh" content="20">' : ''}
<title>${esc(title)} · BrugRide</title>
<meta name="theme-color" content="#090a0d">
<link rel="icon" href="/icons/icon-192.png">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #090a0d; color: #fafafa; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 28px 20px 40px; }
  .brand { font-size: 26px; font-weight: 900; letter-spacing: -1px; margin: 0 0 20px; }
  .brand span { color: #f59e0b; }
  h1 { font-size: 24px; margin: 0 0 8px; }
  p { margin: 0; }
  .lead, .muted { color: #a3a3a3; }
  .status { font-size: 22px; font-weight: 800; margin-bottom: 16px; }
  .status-cancelled { color: #f87171; }
  .card { background: #171717; border: 1px solid #262626; border-radius: 16px; padding: 18px; margin-bottom: 14px; }
  .label { color: #a3a3a3; font-size: 13px; text-transform: uppercase; letter-spacing: .5px; margin-top: 10px; }
  .label:first-child { margin-top: 0; }
  .name { font-size: 24px; font-weight: 800; }
  .badge { display: inline-block; background: rgba(245, 158, 11, .15); color: #fbbf24; font-size: 13px; font-weight: 700; padding: 3px 10px; border-radius: 99px; margin: 6px 0 10px; }
  .car { font-size: 17px; }
  .plate { display: inline-block; margin-top: 8px; background: #fafafa; color: #090a0d; font-size: 24px; font-weight: 800; letter-spacing: 2px; padding: 6px 14px; border-radius: 8px; }
  .notice { background: #fef3c7; color: #78350f; border-radius: 16px; padding: 16px; margin-bottom: 14px; }
  .tips ul { margin: 8px 0 0; padding-left: 20px; }
  .tips li { margin-bottom: 6px; }
  a { color: #fbbf24; }
  .actions { display: flex; flex-direction: column; gap: 10px; margin-top: 20px; }
  .button { display: block; text-align: center; background: #f59e0b; color: #000; font-weight: 800; padding: 16px; border-radius: 14px; text-decoration: none; }
  .button.secondary { background: #262626; color: #fafafa; }
</style>
</head>
<body>
<main>
  <p class="brand">Brug<span>Ride</span></p>
  ${body}
</main>
</body>
</html>`;
}
