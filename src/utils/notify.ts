import { company, config } from '../config';
import { emailLayout, esc, sendMail } from './email';
import { VEHICLE_CLASSES, type VehicleType } from './fare';
import { customerOf, driverName, pickupTime, rideReference, trackUrl, vehicleLabel, type RideRow } from './rideData';

/** A notification must never break the booking it belongs to. */
const deliver = (what: string, send: Promise<unknown>) =>
  send.catch((err) => console.error(`${what} could not be sent:`, (err as Error).message));

const row = (label: string, value: unknown) => (value
  ? `<tr><td style="padding: 4px 12px 4px 0; color: #737373; vertical-align: top;">${esc(label)}</td><td style="padding: 4px 0;">${esc(value)}</td></tr>`
  : '');

const vehicleName = (type: string) => VEHICLE_CLASSES[type as VehicleType]?.name ?? type;

function rideLines(ride: RideRow): [string, unknown][] {
  return [
    ['Pickup time', pickupTime(ride.pickup_at)],
    ['From', ride.pickup_address],
    ['To', ride.dropoff_address],
    ['Vehicle', vehicleName(ride.vehicle_type)],
    ['Price', Number(ride.fare) > 0 ? `€${Number(ride.fare).toFixed(0)}${ride.fixed_route ? ' (fixed rate)' : ''}` : ''],
    ['Note', ride.note],
  ];
}

/** Tell the owners that a customer asked for a ride, in the app or on the website. */
export function notifyOwnersOfRequest(ride: RideRow) {
  if (!config.ownerEmails.length) return;
  const customer = customerOf(ride);
  const web = ride.source === 'web';
  const lines: [string, unknown][] = [
    ['Customer', customer.name], ['Phone', customer.phone], ['Email', customer.email], ...rideLines(ride),
    ['Reference', web ? rideReference(ride.id) : ''],
  ];
  const where = web ? 'on brugride.be' : 'in the BrugRide app';
  return deliver('New ride email', sendMail({
    to: config.ownerEmails,
    subject: `${web ? 'New website booking' : 'New ride request'}: ${ride.pickup_address} → ${ride.dropoff_address}`,
    text: `A customer asked for a ride ${where}.\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nOpen BrugRide and choose the driver: ${config.publicUrl}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;"><b>A customer asked for a ride ${where}.</b> Choose the driver in the app, so the customer sees who is coming.</p>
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

/** Tell a customer who booked on the website that the request arrived, with the page to follow it. */
export function notifyCustomerOfBooking(ride: RideRow) {
  const { email, name } = customerOf(ride);
  if (!email) return;
  const link = trackUrl(ride.track_token);
  // The trip only. The free-text note stays out, so this email cannot be used to send
  // someone else's words to an address that never asked for them.
  const lines: [string, unknown][] = [
    ['Reference', rideReference(ride.id)], ...rideLines(ride).filter(([label]) => label !== 'Note'),
  ];
  return deliver('Booking received email', sendMail({
    to: email,
    subject: `BrugRide received your booking request (${rideReference(ride.id)})`,
    text: `Hello ${name},\n\nBrugRide received your booking request.\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nYour driver's name, car and number plate appear on this page as soon as BrugRide confirms them:\n${link}\n\nNeed to change something? Call BrugRide: ${company.phoneDisplay}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;">Hello ${esc(name)},<br><b>BrugRide received your booking request.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0;">Your driver's name, car and number plate appear on your booking page as soon as BrugRide confirms them.</p>
      <p style="margin: 0;"><a href="${esc(link)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Follow your booking</a></p>
      <p style="margin: 16px 0 0;">Need to change something? Call BrugRide: <a href="tel:${company.phone}">${company.phoneDisplay}</a></p>`),
  }));
}

export type WebsiteMessage = { name: string; email: string; phone?: string; subject?: string; message: string };

/**
 * Passes a message from the website's contact form to the owners. Unlike the notifications
 * above this one throws when it fails, because the visitor must be told to call instead.
 */
export function sendWebsiteMessage(msg: WebsiteMessage) {
  const subject = msg.subject?.trim() || 'Question';
  const lines: [string, unknown][] = [['Name', msg.name], ['Email', msg.email], ['Phone', msg.phone], ['Subject', subject]];
  return sendMail({
    to: config.ownerEmails,
    replyTo: msg.email,
    subject: `Website message: ${subject}`,
    text: `${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${msg.message}\n\nReply to this email to answer ${msg.name}.`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;"><b>Someone wrote to BrugRide on the website.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0; padding: 12px; background: #f5f5f5; border-radius: 10px; white-space: pre-wrap;">${esc(msg.message)}</p>
      <p style="margin: 0; color: #737373;">Reply to this email to answer ${esc(msg.name)}.</p>`),
  });
}
