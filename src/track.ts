import { Router } from 'express';
import { pool } from './db/pool';
import { company } from './config';
import { esc } from './utils/email';
import { VEHICLE_CLASSES, type VehicleType } from './utils/fare';
import {
  RIDE_SELECT,
  buildLiveRideState,
  driverName,
  pickupTime,
  vehicleLabel,
  type RideRow,
} from './utils/rideData';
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

async function loadTrackRide(token: string): Promise<{ ride: RideRow; expired: boolean } | null> {
  if (!isUuid(token)) return null;
  const { rows } = await pool.query(
    `${RIDE_SELECT} WHERE r.track_token = $1
       OR r.id IN (SELECT ride_id FROM ride_shares WHERE share_token = $1)
     LIMIT 1`,
    [token]
  );
  const ride: RideRow | undefined = rows[0];
  if (!ride) return null;
  const ended = ['completed', 'cancelled'].includes(ride.status);
  const now = Date.now();
  const expired =
    (ended && now - new Date(ride.completed_at ?? ride.cancelled_at ?? ride.created_at).getTime() > 24 * 3600_000) ||
    (ride.pickup_at != null && now - new Date(ride.pickup_at).getTime() > 24 * 3600_000) ||
    (ride.pickup_at == null && now - new Date(ride.created_at).getTime() > 48 * 3600_000);
  return { ride, expired };
}

/**
 * The public "who is driving me" page with an Uber-style live map. Anyone holding the secret
 * link sees the driver, car, number plate, and live moving car on the map — no customer PII.
 */
export function trackPage(): Router {
  const router = Router();

  // External self-hosted client script (keeps Helmet script-src 'self' 100% intact)
  router.get('/track/track-map.js', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/javascript; charset=utf-8').send(TRACK_MAP_JS);
  });

  // Live JSON state polled every 4s by track-map.js (no customer PII, no stale driver coords)
  router.get('/track/:token/state', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    const found = await loadTrackRide(req.params.token);
    if (!found || found.expired) {
      res.status(404).json({ message: 'Link not found' });
      return;
    }
    const { ride } = found;
    const ended = ['completed', 'cancelled'].includes(ride.status);
    const live = await buildLiveRideState(ride, 'customer');
    const name = driverName(ride);
    res.json({
      status: ride.status,
      headline: HEADLINES[ride.status] ?? 'Your BrugRide',
      ended,
      driver: !ended && name ? {
        name,
        car: vehicleLabel(ride),
        licensePlate: ride.license_plate || '',
        permitNumber: ride.d_permit_number || '',
        isOwner: Boolean(ride.d_is_owner),
      } : null,
      pickup: !ended && (live.ride.pickup.latitude || live.ride.pickup.longitude) ? {
        latitude: live.ride.pickup.latitude,
        longitude: live.ride.pickup.longitude,
        address: live.ride.pickup.address,
      } : null,
      dropoff: !ended && (live.ride.dropoff.latitude || live.ride.dropoff.longitude) ? {
        latitude: live.ride.dropoff.latitude,
        longitude: live.ride.dropoff.longitude,
        address: live.ride.dropoff.address,
      } : null,
      driverLocation: ended ? null : live.driverLocation,
      tripRoute: ended ? null : live.tripRoute,
      activeRoute: ended ? null : live.activeRoute,
      etaMinutes: ended ? null : live.etaMinutes,
      remainingKm: ended ? null : live.remainingKm,
    });
  });

  router.get('/track/:token', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    const token = req.params.token;
    const found = await loadTrackRide(token);
    if (!found || found.expired) {
      res.status(404).type('html').send(page('Link not found', `
        <h1>This link is no longer active</h1>
        <p class="lead">Ride links stop working one day after the ride.</p>
        ${contact()}`));
      return;
    }
    const { ride } = found;
    const ended = ['completed', 'cancelled'].includes(ride.status);
    res.type('html').send(page(HEADLINES[ride.status] ?? 'Your BrugRide', rideView(ride, token), !ended));
  });

  return router;
}

function rideView(ride: RideRow, token: string): string {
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

  const mapSection = ended ? '' : `
    <div class="map-wrap" id="live-map-wrap" data-token="${esc(token)}">
      <div id="live-map" class="map"></div>
      <div id="eta-pill" class="eta-pill" hidden></div>
    </div>`;

  const driver = !name ? (ride.status === 'searching' ? `
    <div class="card" id="driver-card"><p class="muted">Your driver's name, car, number plate and live map appear here as soon as BrugRide confirms them. This page updates live.</p></div>` : '')
    : `
    <div class="card" id="driver-card">
      <p class="label">Your driver</p>
      <p class="name">${esc(name)}</p>
      ${ride.d_is_owner ? '<p class="badge">Owner of BrugRide</p>' : '<p class="badge">Registered by BrugRide</p>'}
      ${car ? `<p class="car">${esc(car)}</p>` : ''}
      ${ride.license_plate ? `<p class="plate">${esc(ride.license_plate)}</p>` : ''}
      ${ride.d_permit_number ? `<p class="muted">Driver pass ${esc(ride.d_permit_number)}</p>` : ''}
      ${!car && !ride.license_plate ? `<p class="muted">Ask the driver for their name before you get in. Not sure? Call BrugRide.</p>` : ''}
    </div>`;

  return `
    <p id="status-headline" class="status status-${esc(ride.status)}">${esc(HEADLINES[ride.status] ?? '')}</p>
    ${changed}
    ${mapSection}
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

function page(title: string, body: string, liveMap = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${esc(title)} · BrugRide</title>
<meta name="theme-color" content="#090a0d">
<link rel="icon" href="/icons/icon-192.png">
${liveMap ? '<link rel="stylesheet" href="/vendor/leaflet/leaflet.css">' : ''}
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #090a0d; color: #fafafa; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  main { max-width: 520px; margin: 0 auto; padding: 24px 18px 40px; }
  .brand { font-size: 26px; font-weight: 900; letter-spacing: -1px; margin: 0 0 16px; }
  .brand span { color: #f59e0b; }
  h1 { font-size: 24px; margin: 0 0 8px; }
  p { margin: 0; }
  .lead, .muted { color: #a3a3a3; }
  .status { font-size: 21px; font-weight: 800; margin-bottom: 14px; }
  .status-cancelled { color: #f87171; }
  .map-wrap { position: relative; border-radius: 18px; overflow: hidden; border: 1px solid #262626; margin-bottom: 14px; background: #12141a; }
  .map { width: 100%; height: 290px; background: #12141a; }
  .eta-pill { position: absolute; top: 12px; left: 12px; z-index: 600; background: rgba(9, 10, 13, 0.92); color: #fafafa; border: 1px solid #f59e0b; border-radius: 99px; padding: 6px 14px; font-size: 13px; font-weight: 800; box-shadow: 0 6px 20px rgba(0,0,0,.45); }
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
  .br-pin { width: 18px; height: 18px; border-radius: 50%; border: 3px solid #fff; box-shadow: 0 2px 8px rgba(0,0,0,.6); }
  .br-pin-pickup { background: #f59e0b; }
  .br-pin-dropoff { background: #ef4444; }
  .br-taxi { width: 38px; height: 38px; border-radius: 50%; background: #f59e0b; color: #090a0d; border: 3px solid #fff; display: flex; align-items: center; justify-content: center; font-weight: 900; font-size: 18px; box-shadow: 0 4px 14px rgba(0,0,0,.6); transition: transform .6s ease; }
</style>
</head>
<body>
<main>
  <p class="brand">Brug<span>Ride</span></p>
  ${body}
</main>
${liveMap ? '<script src="/vendor/leaflet/leaflet.js" defer></script><script src="/track/track-map.js" defer></script>' : ''}
</body>
</html>`;
}

const TRACK_MAP_JS = `(function () {
  var wrap = document.getElementById('live-map-wrap');
  if (!wrap || typeof L === 'undefined') return;
  var token = wrap.getAttribute('data-token');
  if (!token) return;

  var map = L.map('live-map', { zoomControl: false, attributionControl: false }).setView([51.2093, 3.2247], 13);
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    subdomains: 'abcd',
    maxZoom: 19,
  }).addTo(map);

  var pickupMarker = null;
  var dropoffMarker = null;
  var driverMarker = null;
  var tripLine = null;
  var activeLine = null;
  var fittedOnce = false;
  var lastStatus = null;
  var lastDriverName = null;

  var pickupIcon = L.divIcon({ className: '', html: '<div class="br-pin br-pin-pickup"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  var dropoffIcon = L.divIcon({ className: '', html: '<div class="br-pin br-pin-dropoff"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  function taxiIcon(heading) {
    var deg = typeof heading === 'number' && isFinite(heading) ? Math.round(heading) : 0;
    return L.divIcon({
      className: '',
      html: '<div class="br-taxi" style="transform:rotate(' + deg + 'deg)">▲</div>',
      iconSize: [38, 38],
      iconAnchor: [19, 19],
    });
  }

  function updateUI(data) {
    var headline = document.getElementById('status-headline');
    if (headline && data.headline) {
      headline.textContent = data.headline;
      headline.className = data.status === 'cancelled' ? 'status status-cancelled' : 'status';
    }
    var driverNameNow = data.driver && data.driver.name ? data.driver.name : null;
    if (
      (lastStatus && lastStatus !== data.status && (data.ended || (lastStatus === 'searching' && driverNameNow))) ||
      (lastDriverName && driverNameNow && lastDriverName !== driverNameNow)
    ) {
      window.location.reload();
      return;
    }
    lastStatus = data.status;
    lastDriverName = driverNameNow;

    var etaPill = document.getElementById('eta-pill');
    if (etaPill) {
      if (data.driverLocation && typeof data.etaMinutes === 'number') {
        var target = data.status === 'in_progress' ? 'to destination' : 'away';
        var kmText = typeof data.remainingKm === 'number' ? ' · ' + data.remainingKm + ' km' : '';
        etaPill.textContent = data.etaMinutes + ' min ' + target + kmText + ' · LIVE';
        etaPill.hidden = false;
      } else if (data.driver) {
        etaPill.textContent = 'Driver confirmed · waiting for GPS';
        etaPill.hidden = false;
      } else {
        etaPill.hidden = true;
      }
    }

    var points = [];
    if (data.pickup) {
      var p = [data.pickup.latitude, data.pickup.longitude];
      points.push(p);
      if (!pickupMarker) pickupMarker = L.marker(p, { icon: pickupIcon }).addTo(map);
      else pickupMarker.setLatLng(p);
    }
    if (data.dropoff) {
      var d = [data.dropoff.latitude, data.dropoff.longitude];
      points.push(d);
      if (!dropoffMarker) dropoffMarker = L.marker(d, { icon: dropoffIcon }).addTo(map);
      else dropoffMarker.setLatLng(d);
    }
    if (data.driverLocation) {
      var dl = [data.driverLocation.latitude, data.driverLocation.longitude];
      points.push(dl);
      if (!driverMarker) driverMarker = L.marker(dl, { icon: taxiIcon(data.driverLocation.heading), zIndexOffset: 500 }).addTo(map);
      else {
        driverMarker.setLatLng(dl);
        driverMarker.setIcon(taxiIcon(data.driverLocation.heading));
      }
    }

    if (tripLine) { map.removeLayer(tripLine); tripLine = null; }
    if (Array.isArray(data.tripRoute) && data.tripRoute.length >= 2) {
      tripLine = L.polyline(data.tripRoute, { color: '#52525b', weight: 4, opacity: 0.7, dashArray: '6 8' }).addTo(map);
    }

    if (activeLine) { map.removeLayer(activeLine); activeLine = null; }
    if (Array.isArray(data.activeRoute) && data.activeRoute.length >= 2) {
      activeLine = L.polyline(data.activeRoute, { color: '#f59e0b', weight: 5, opacity: 0.95 }).addTo(map);
    }

    if (!fittedOnce && points.length > 0) {
      fittedOnce = true;
      if (points.length === 1) map.setView(points[0], 15);
      else map.fitBounds(L.latLngBounds(points), { padding: [44, 44], maxZoom: 16 });
    }
  }

  function poll() {
    if (document.hidden) return;
    fetch('/track/' + encodeURIComponent(token) + '/state', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) updateUI(d); })
      .catch(function () {});
  }

  poll();
  setInterval(poll, 4000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
})();
`;
