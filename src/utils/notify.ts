import { company, config } from '../config';
import { emailLayout, esc, sendMail } from './email';
import { VEHICLE_CLASSES, type VehicleType } from './fare';
import { customerOf, driverName, trackUrl, vehicleLabel, type RideRow } from './rideData';

/** A notification must never break the booking it belongs to. */
const deliver = (what: string, send: Promise<unknown>) =>
  send.catch((err) => console.error(`${what} could not be sent:`, (err as Error).message));

const row = (label: string, value: unknown) => (value
  ? `<tr><td style="padding: 4px 12px 4px 0; color: #737373; vertical-align: top;">${esc(label)}</td><td style="padding: 4px 0;">${esc(value)}</td></tr>`
  : '');

const vehicleName = (type: string) => VEHICLE_CLASSES[type as VehicleType]?.name ?? type;

function rideLines(ride: RideRow): [string, unknown][] {
  return [
    ['From', ride.pickup_address],
    ['To', ride.dropoff_address],
    ['Vehicle', vehicleName(ride.vehicle_type)],
    ['Price', Number(ride.fare) > 0 ? `€${Number(ride.fare).toFixed(0)}${ride.fixed_route ? ' (fixed rate)' : ''}` : ''],
    ['Note', ride.note],
  ];
}

/** Tell the owners that a customer asked for a ride in the app. */
export function notifyOwnersOfRequest(ride: RideRow) {
  if (!config.ownerEmails.length) return;
  const customer = customerOf(ride);
  const lines: [string, unknown][] = [
    ['Customer', customer.name], ['Phone', customer.phone], ['Email', customer.email], ...rideLines(ride),
  ];
  return deliver('New ride email', sendMail({
    to: config.ownerEmails,
    subject: `New ride request: ${ride.pickup_address} → ${ride.dropoff_address}`,
    text: `A customer asked for a ride in the BrugRide app.\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nOpen BrugRide and choose the driver: ${config.publicUrl}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;"><b>A customer asked for a ride.</b> Choose the driver in the app, so the customer sees who is coming.</p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 24px 0 0;"><a href="${esc(config.publicUrl)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Open BrugRide</a></p>`),
  }));
}

export function notifyOwnersOfCancellation(ride: RideRow) {
  if (!config.ownerEmails.length) return;
  const customer = customerOf(ride);
  const driver = driverName(ride);
  return deliver('Cancellation email', sendMail({
    to: config.ownerEmails,
    subject: `Ride cancelled by the customer: ${ride.pickup_address}`,
    text: `${customer.name} cancelled the ride from ${ride.pickup_address} to ${ride.dropoff_address}.${driver ? `\nDriver who was planned: ${driver}. Please let them know.` : ''}`,
    html: emailLayout(`
      <p style="margin: 0 0 12px;"><b>${esc(customer.name)} cancelled a ride.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${rideLines(ride).map(([k, v]) => row(k, v)).join('')}${row('Planned driver', driver)}</table>
      ${driver ? '<p style="margin: 16px 0 0;">Please let the driver know.</p>' : ''}`),
  }));
}

/** Tell the customer who is driving them, and again whenever that changes. */
export function notifyCustomerOfDriver(ride: RideRow, previousDriver?: string) {
  const { email } = customerOf(ride);
  const driver = driverName(ride);
  if (!email || !driver) return;
  const car = vehicleLabel(ride);
  const link = trackUrl(ride.track_token);
  const intro = previousDriver
    ? `Your driver has changed. ${previousDriver} can no longer take your ride, so BrugRide has asked ${driver} to drive you.`
    : `${driver} will drive you.`;
  const lines: [string, unknown][] = [
    ['Driver', driver], ['Car', car], ['Number plate', ride.license_plate], ['Driver pass', ride.d_permit_number],
    ['From', ride.pickup_address], ['To', ride.dropoff_address],
  ];
  return deliver('Driver email', sendMail({
    to: email,
    subject: previousDriver ? `Your BrugRide driver has changed: ${driver}` : `Your BrugRide driver: ${driver}`,
    text: `${intro}\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nBefore you get in, check that the driver and the number plate match.\nFollow your ride: ${link}\nQuestions? Call BrugRide: ${company.phoneDisplay}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;">${esc(intro)}</p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0; padding: 12px; background: #fef3c7; border-radius: 10px;">Before you get in, check that the driver and the number plate match.</p>
      <p style="margin: 0;"><a href="${esc(link)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Follow your ride</a></p>
      <p style="margin: 16px 0 0;">Questions? Call BrugRide: <a href="tel:${company.phone}">${company.phoneDisplay}</a></p>`),
  }));
}
