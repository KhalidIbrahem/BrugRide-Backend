import { company, config } from '../config';
import { emailLayout, esc, sendMail, sendMailWithRetry } from './email';
import { VEHICLE_CLASSES, type VehicleType } from './fare';
import { sendPushToOwners, sendPushToUser } from './push';
import { customerOf, driverName, pickupTime, rideReference, trackUrl, vehicleLabel, type RideRow } from './rideData';

/** A notification must never break the booking it belongs to, but failures are logged with full diagnostics. */
const deliver = (what: string, send: Promise<unknown>) =>
  send.catch((err: any) => console.error(`${what} could not be sent:`, {
    message: err?.message,
    code: err?.code,
    responseCode: err?.responseCode,
    command: err?.command,
    response: err?.response,
  }));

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

/** Optional instant Telegram alert to the owner/drivers when TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID are set. */
async function sendTelegramToOwners(text: string): Promise<void> {
  if (!config.telegram.botToken || !config.telegram.chatIds.length) return;
  const endpoint = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
  await Promise.allSettled(
    config.telegram.chatIds.map(async (chatId) => {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          console.error('Telegram alert failed:', { chatId, status: res.status, body: body.slice(0, 200) });
        }
      } catch (err: any) {
        // Log only error name/code — never log the endpoint URL containing the bot token
        console.error('Telegram alert request error:', { chatId, name: err?.name, code: err?.code });
      }
    })
  );
}

/** Tell the owners that a customer asked for a ride — via Web Push, optional Telegram, and Email. */
export function notifyOwnersOfRequest(ride: RideRow) {
  const customer = customerOf(ride);
  const web = ride.source === 'web';
  const fare = Number(ride.fare);
  const priceText = fare > 0 ? ` (€${fare.toFixed(0)})` : '';
  const when = pickupTime(ride.pickup_at);

  // 1. Instant Web Push alert to all subscribed owner phones/browsers
  deliver('New ride push', sendPushToOwners({
    title: web ? 'New website booking!' : 'New taxi request!',
    body: `${customer.name}: ${ride.pickup_address} → ${ride.dropoff_address}${priceText}${when ? ` · ${when}` : ' · NOW'}`,
    url: '/',
    tag: `ride-request-${ride.id}`,
    rideId: ride.id,
    requireInteraction: true,
  }));

  // 2. Instant Telegram alert (when configured)
  const lines: [string, unknown][] = [
    ['Customer', customer.name], ['Phone', customer.phone], ['Email', customer.email], ...rideLines(ride),
    ['Reference', rideReference(ride.id)],
  ];
  const where = web ? 'on brugride.be' : 'in the BrugRide app';
  const plainSummary = lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');

  deliver('New ride Telegram', sendTelegramToOwners(
    `🚕 ${web ? 'NEW WEBSITE BOOKING' : 'NEW APP RIDE REQUEST'}\n\n${plainSummary}\n\nOpen Dispatch: ${config.publicUrl}`
  ));

  // 3. Email notification with retry
  if (!config.ownerEmails.length) return;
  return deliver('New ride email', sendMailWithRetry({
    to: config.ownerEmails,
    subject: `${web ? 'New website booking' : 'New ride request'}: ${ride.pickup_address} → ${ride.dropoff_address}`,
    text: `A customer asked for a ride ${where}.\n\n${plainSummary}\n\nOpen BrugRide and choose the driver: ${config.publicUrl}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;"><b>A customer asked for a ride ${where}.</b> Choose the driver in the app, so the customer sees who is coming.</p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 24px 0 0;"><a href="${esc(config.publicUrl)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Open BrugRide</a></p>`),
  }));
}

export function notifyOwnersOfCancellation(ride: RideRow) {
  const customer = customerOf(ride);
  const driver = driverName(ride);

  deliver('Cancellation push', sendPushToOwners({
    title: 'Ride cancelled by customer',
    body: `${customer.name} cancelled ${ride.pickup_address} → ${ride.dropoff_address}${driver ? ` (Driver: ${driver})` : ''}`,
    url: '/',
    tag: `ride-cancel-${ride.id}`,
    rideId: ride.id,
  }));

  deliver('Cancellation Telegram', sendTelegramToOwners(
    `❌ RIDE CANCELLED BY CUSTOMER\nCustomer: ${customer.name}\nFrom: ${ride.pickup_address}\nTo: ${ride.dropoff_address}${driver ? `\nPlanned driver: ${driver}` : ''}`
  ));

  if (!config.ownerEmails.length) return;
  return deliver('Cancellation email', sendMailWithRetry({
    to: config.ownerEmails,
    subject: `Ride cancelled by the customer: ${ride.pickup_address}`,
    text: `${customer.name} cancelled the ride from ${ride.pickup_address} to ${ride.dropoff_address}.${driver ? `\nDriver who was planned: ${driver}. Please let them know.` : ''}`,
    html: emailLayout(`
      <p style="margin: 0 0 12px;"><b>${esc(customer.name)} cancelled a ride.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${rideLines(ride).map(([k, v]) => row(k, v)).join('')}${row('Planned driver', driver)}</table>
      ${driver ? '<p style="margin: 16px 0 0;">Please let the driver know.</p>' : ''}`),
  }));
}

/** Tell the customer who is driving them (Web Push + Email), and again whenever that changes. */
export function notifyCustomerOfDriver(ride: RideRow, previousDriver?: string) {
  const { email } = customerOf(ride);
  const driver = driverName(ride);
  if (!driver) return;
  const car = vehicleLabel(ride);
  const link = trackUrl(ride.track_token);

  if (ride.user_id) {
    deliver('Customer driver push', sendPushToUser(ride.user_id, {
      title: previousDriver ? 'Your BrugRide driver changed' : 'Your BrugRide driver is confirmed!',
      body: `${driver}${car ? ` · ${car}` : ''}${ride.license_plate ? ` · ${ride.license_plate}` : ''}`,
      url: '/',
      tag: `ride-driver-${ride.id}`,
      rideId: ride.id,
      requireInteraction: true,
    }));
  }

  if (!email) return;
  const intro = previousDriver
    ? `Your driver has changed. ${previousDriver} can no longer take your ride, so BrugRide has asked ${driver} to drive you.`
    : `${driver} will drive you.`;
  const lines: [string, unknown][] = [
    ['Driver', driver], ['Car', car], ['Number plate', ride.license_plate], ['Driver pass', ride.d_permit_number],
    ['From', ride.pickup_address], ['To', ride.dropoff_address],
  ];
  return deliver('Driver email', sendMailWithRetry({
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

/** Tell an app customer via Web Push that their driver is on the way. */
export function notifyCustomerOfArrival(ride: RideRow) {
  if (!ride.user_id) return;
  const driver = driverName(ride);
  const car = vehicleLabel(ride);
  deliver('Driver arriving push', sendPushToUser(ride.user_id, {
    title: 'Your BrugRide taxi is on the way',
    body: [driver, car, ride.license_plate].filter(Boolean).join(' · ') || `Heading to ${ride.pickup_address}`,
    url: '/',
    tag: `ride-arriving-${ride.id}`,
    rideId: ride.id,
  }));
}

/** Tell the customer when BrugRide cancels a ride (Web Push + Email). */
export function notifyCustomerOfCancellation(ride: RideRow) {
  if (ride.user_id) {
    deliver('Customer cancellation push', sendPushToUser(ride.user_id, {
      title: 'BrugRide cancelled your ride',
      body: `Call ${company.phoneDisplay} and we will arrange another taxi for you.`,
      url: '/',
      tag: `ride-cancelled-${ride.id}`,
      rideId: ride.id,
      requireInteraction: true,
    }));
  }

  const { email, name } = customerOf(ride);
  if (!email) return;
  const lines: [string, unknown][] = [
    ['Reference', rideReference(ride.id)], ...rideLines(ride).filter(([label]) => label !== 'Note'),
  ];
  return deliver('Customer cancellation email', sendMailWithRetry({
    to: email,
    subject: `Your BrugRide booking was cancelled (${rideReference(ride.id)})`,
    text: `Hello ${name},\n\nSorry, BrugRide had to cancel your ride request.\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nCall or WhatsApp BrugRide to arrange another taxi: ${company.phoneDisplay}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;">Hello ${esc(name)},<br><b>Sorry, BrugRide had to cancel your ride request.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0 0;">Call BrugRide and we will arrange another taxi for you: <a href="tel:${company.phone}">${company.phoneDisplay}</a></p>`),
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
  return deliver('Booking received email', sendMailWithRetry({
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
