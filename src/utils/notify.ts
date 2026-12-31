import { company, config } from '../config';
import { pool } from '../db/pool';
import { emailLayout, esc, sendMail, sendMailWithRetry } from './email';
import { VEHICLE_CLASSES, type VehicleType } from './fare';
import { sendPushToOwners, sendPushToUser } from './push';
import { customerOf, driverName, pickupTime, rideReference, trackUrl, vehicleLabel, type RideRow } from './rideData';
import { normalizeWhatsAppDigits, sendWhatsAppToOwners, sendWhatsAppToPhone } from './whatsapp';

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

/** Tell the owners that a customer asked for a ride — via WhatsApp, Web Push, optional Telegram, and Email. */
export function notifyOwnersOfRequest(ride: RideRow) {
  const customer = customerOf(ride);
  const web = ride.source === 'web';
  const fare = Number(ride.fare);
  const priceText = fare > 0 ? `€${fare.toFixed(0)}${ride.fixed_route ? ' (fixed)' : ''}` : '';
  const when = pickupTime(ride.pickup_at);
  const ref = rideReference(ride.id);

  // 1. Instant WhatsApp alert (Meta Cloud API or Twilio WhatsApp)
  const whatsappText = [
    `🚕 *${web ? 'NEW WEBSITE BOOKING' : 'NEW TAXI REQUEST (NOW)'}* (${ref})`,
    `👤 ${customer.name}`,
    customer.phone ? `📞 ${customer.phone}` : '',
    when ? `🕒 Pickup: ${when}` : '🕒 Pickup: NOW',
    `📍 From: ${ride.pickup_address}`,
    `🏁 To: ${ride.dropoff_address}`,
    `🚘 ${vehicleName(ride.vehicle_type)}${priceText ? ` · ${priceText}` : ''}`,
    ride.note ? `📝 ${ride.note}` : '',
    `👉 Open Dispatch: ${config.publicUrl}`,
  ].filter(Boolean).join('\n');

  deliver('New ride WhatsApp', sendWhatsAppToOwners(whatsappText, [
    customer.name,
    customer.phone || 'Not provided',
    ride.pickup_address,
    ride.dropoff_address,
    `${when || 'NOW'}${priceText ? ` · ${priceText}` : ''}`,
  ]));

  // 2. Instant Web Push alert to all subscribed owner phones/browsers
  deliver('New ride push', sendPushToOwners({
    title: web ? 'New website booking!' : 'New taxi request!',
    body: `${customer.name}: ${ride.pickup_address} → ${ride.dropoff_address}${priceText ? ` (${priceText})` : ''}${when ? ` · ${when}` : ' · NOW'}`,
    url: '/',
    tag: `ride-request-${ride.id}`,
    rideId: ride.id,
    requireInteraction: true,
  }));

  // 3. Instant Telegram alert (when configured)
  const lines: [string, unknown][] = [
    ['Customer', customer.name], ['Phone', customer.phone], ['Email', customer.email], ...rideLines(ride),
    ['Reference', ref],
  ];
  const where = web ? 'on brugride.be' : 'in the BrugRide app';
  const plainSummary = lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');

  deliver('New ride Telegram', sendTelegramToOwners(
    `🚕 ${web ? 'NEW WEBSITE BOOKING' : 'NEW APP RIDE REQUEST'}\n\n${plainSummary}\n\nOpen Dispatch: ${config.publicUrl}`
  ));

  // 4. Email notification with retry (can be turned off with OWNER_EMAIL_ALERTS=false once WhatsApp is primary)
  if (!config.whatsapp.ownerEmailAlerts || !config.ownerEmails.length) return;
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

/** Tell an assigned driver (via WhatsApp + Web Push) that a ride has been given to them. */
export function notifyDriverOfAssignment(ride: RideRow) {
  const driver = driverName(ride);
  if (!driver) return;
  const customer = customerOf(ride);
  const when = pickupTime(ride.pickup_at);
  const fare = Number(ride.fare);
  const priceText = fare > 0 ? `€${fare.toFixed(0)}` : '';

  if (config.whatsapp.notifyDrivers && ride.d_phone) {
    const driverDigits = normalizeWhatsAppDigits(ride.d_phone);
    const ownerDigits = new Set(config.whatsapp.ownerTo.map(normalizeWhatsAppDigits).filter(Boolean));
    // Avoid double-messaging the owner's own WhatsApp right after they assigned themselves
    if (driverDigits && !ownerDigits.has(driverDigits)) {
      const msg = [
        `🚖 *NEW ASSIGNED RIDE* (${rideReference(ride.id)})`,
        `👤 Customer: ${customer.name}${customer.phone ? ` (${customer.phone})` : ''}`,
        when ? `🕒 Pickup: ${when}` : '🕒 Pickup: NOW',
        `📍 From: ${ride.pickup_address}`,
        `🏁 To: ${ride.dropoff_address}`,
        priceText ? `💶 Fare: ${priceText}` : '',
        ride.note ? `📝 ${ride.note}` : '',
        `👉 Open Driver App & Live Map: ${config.publicUrl}`,
      ].filter(Boolean).join('\n');
      deliver('Driver assignment WhatsApp', sendWhatsAppToPhone(ride.d_phone, msg));
    }
  }

  if (ride.d_email) {
    deliver(
      'Driver assignment push',
      pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [ride.d_email]).then(({ rows }) => {
        if (!rows[0]?.id) return;
        return sendPushToUser(rows[0].id, {
          title: 'New ride assigned to you!',
          body: `${customer.name}: ${ride.pickup_address} → ${ride.dropoff_address}${when ? ` · ${when}` : ' · NOW'}`,
          url: '/',
          tag: `driver-assigned-${ride.id}`,
          rideId: ride.id,
          requireInteraction: true,
        });
      })
    );
  }
}

export function notifyOwnersOfCancellation(ride: RideRow) {
  const customer = customerOf(ride);
  const driver = driverName(ride);

  const whatsappCancel = [
    `❌ *RIDE CANCELLED BY CUSTOMER* (${rideReference(ride.id)})`,
    `👤 ${customer.name}`,
    `📍 ${ride.pickup_address} → ${ride.dropoff_address}`,
    driver ? `🚘 Planned driver: ${driver}` : '',
  ].filter(Boolean).join('\n');
  deliver('Cancellation WhatsApp', sendWhatsAppToOwners(whatsappCancel));

  if (config.whatsapp.notifyDrivers && ride.d_phone) {
    const driverDigits = normalizeWhatsAppDigits(ride.d_phone);
    const ownerDigits = new Set(config.whatsapp.ownerTo.map(normalizeWhatsAppDigits).filter(Boolean));
    if (driverDigits && !ownerDigits.has(driverDigits)) {
      deliver('Driver cancellation WhatsApp', sendWhatsAppToPhone(ride.d_phone, whatsappCancel));
    }
  }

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

  if (!config.whatsapp.ownerEmailAlerts || !config.ownerEmails.length) return;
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
    text: `${intro}\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nBefore you get in, check that the driver and the number plate match.\nTrack your driver live on the map: ${link}\nQuestions? Call BrugRide: ${company.phoneDisplay}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;">${esc(intro)}</p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0; padding: 12px; background: #fef3c7; border-radius: 10px;">Before you get in, check that the driver and the number plate match.</p>
      <p style="margin: 0;"><a href="${esc(link)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Track your driver live</a></p>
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
  const lines: [string, unknown][] = [
    ['Reference', rideReference(ride.id)], ...rideLines(ride).filter(([label]) => label !== 'Note'),
  ];
  return deliver('Booking received email', sendMailWithRetry({
    to: email,
    subject: `BrugRide received your booking request (${rideReference(ride.id)})`,
    text: `Hello ${name},\n\nBrugRide received your booking request.\n\n${lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nYour driver's name, car, number plate and live map appear on this page as soon as BrugRide confirms them:\n${link}\n\nNeed to change something? Call BrugRide: ${company.phoneDisplay}`,
    html: emailLayout(`
      <p style="margin: 0 0 16px;">Hello ${esc(name)},<br><b>BrugRide received your booking request.</b></p>
      <table style="border-collapse: collapse; font-size: 15px;">${lines.map(([k, v]) => row(k, v)).join('')}</table>
      <p style="margin: 16px 0;">Your driver's name, car, number plate and live map appear on your booking page as soon as BrugRide confirms them.</p>
      <p style="margin: 0;"><a href="${esc(link)}" style="background: #f59e0b; color: #000; font-weight: 700; padding: 12px 20px; border-radius: 10px; text-decoration: none;">Follow your booking live</a></p>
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
  deliver('Website message WhatsApp', sendWhatsAppToOwners(
    `💬 *WEBSITE MESSAGE*\n👤 ${msg.name}\n✉️ ${msg.email}${msg.phone ? `\n📞 ${msg.phone}` : ''}\n📌 ${subject}\n\n${msg.message.slice(0, 600)}`
  ));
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
