import { config, whatsappProvider } from '../config';

/**
 * Automatic WhatsApp alerting via Meta WhatsApp Cloud API or Twilio WhatsApp API.
 * Auto-activates whichever provider credentials are configured in the environment.
 * Tokens and auth headers are never written to logs.
 */

export function normalizeWhatsAppDigits(raw: string): string | null {
  const cleaned = raw.trim().replace(/^whatsapp:/i, '');
  let digits = cleaned.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 10) {
    // Belgian local mobile/landline format -> country code 32
    digits = `32${digits.slice(1)}`;
  }
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}

const maskPhone = (digits: string) =>
  digits.length > 6 ? `+${digits.slice(0, 2)}***${digits.slice(-4)}` : '***';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type SendResult = { ok: boolean; provider?: 'meta' | 'twilio'; status?: number; error?: string };

async function sendViaMeta(toDigits: string, text: string, templateParams?: string[]): Promise<SendResult> {
  const { token, phoneNumberId, templateName, templateLang } = config.whatsapp.meta;
  if (!token || !phoneNumberId) return { ok: false, error: 'meta-not-configured' };

  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`;
  const payload = templateName && templateParams?.length
    ? {
        messaging_product: 'whatsapp',
        to: toDigits,
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLang || 'en' },
          components: [{
            type: 'body',
            parameters: templateParams.map((p) => ({ type: 'text', text: p.slice(0, 900) })),
          }],
        },
      }
    : {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'text',
        text: { preview_url: false, body: text.slice(0, 3900) },
      };

  const delays = [0, 1_500, 4_000];
  let lastStatus = 0;
  let lastError = 'request-failed';

  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await wait(delays[i]);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, provider: 'meta', status: res.status };
      const errBody = await res.text().catch(() => '');
      lastError = errBody.slice(0, 200);
      // Do not retry permanent 4xx errors
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err: any) {
      lastError = err?.name || 'network-error';
    }
  }

  console.error('Meta WhatsApp delivery failed:', { to: maskPhone(toDigits), status: lastStatus, error: lastError });
  return { ok: false, provider: 'meta', status: lastStatus, error: lastError };
}

async function sendViaTwilio(toDigits: string, text: string): Promise<SendResult> {
  const { accountSid, authToken, from } = config.whatsapp.twilio;
  if (!accountSid || !authToken || !from) return { ok: false, error: 'twilio-not-configured' };

  const fromDigits = normalizeWhatsAppDigits(from);
  if (!fromDigits) return { ok: false, error: 'invalid-twilio-from' };

  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
  const authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
  const body = new URLSearchParams({
    From: `whatsapp:+${fromDigits}`,
    To: `whatsapp:+${toDigits}`,
    Body: text.slice(0, 1550),
  });

  const delays = [0, 1_500, 4_000];
  let lastStatus = 0;
  let lastError = 'request-failed';

  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await wait(delays[i]);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, provider: 'twilio', status: res.status };
      const errBody = await res.text().catch(() => '');
      lastError = errBody.slice(0, 200);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err: any) {
      lastError = err?.name || 'network-error';
    }
  }

  console.error('Twilio WhatsApp delivery failed:', { to: maskPhone(toDigits), status: lastStatus, error: lastError });
  return { ok: false, provider: 'twilio', status: lastStatus, error: lastError };
}

/** Sends a WhatsApp message to one phone number, preferring Meta Cloud API with automatic Twilio fallback. */
export async function sendWhatsAppToPhone(
  rawPhone: string,
  text: string,
  templateParams?: string[]
): Promise<SendResult> {
  const digits = normalizeWhatsAppDigits(rawPhone);
  if (!digits) return { ok: false, error: 'invalid-phone' };

  const hasMeta = Boolean(config.whatsapp.meta.token && config.whatsapp.meta.phoneNumberId);
  const hasTwilio = Boolean(
    config.whatsapp.twilio.accountSid && config.whatsapp.twilio.authToken && config.whatsapp.twilio.from
  );

  if (!hasMeta && !hasTwilio) {
    if (!config.isProduction) {
      console.log(`[DEV] WhatsApp to ${maskPhone(digits)}:\n${text}\n`);
    }
    return { ok: false, error: 'whatsapp-not-configured' };
  }

  if (hasMeta) {
    const res = await sendViaMeta(digits, text, templateParams);
    if (res.ok || !hasTwilio) return res;
    return sendViaTwilio(digits, text);
  }
  return sendViaTwilio(digits, text);
}

/** Sends a WhatsApp alert to all configured owner WhatsApp numbers (`WHATSAPP_OWNER_TO`). */
export async function sendWhatsAppToOwners(
  text: string,
  templateParams?: string[]
): Promise<{ sent: number; failed: number; provider: 'meta' | 'twilio' | null }> {
  const provider = whatsappProvider();
  const recipients = Array.from(
    new Set(config.whatsapp.ownerTo.map(normalizeWhatsAppDigits).filter((d): d is string => Boolean(d)))
  );
  if (!provider || !recipients.length) {
    if (!config.isProduction && recipients.length) {
      console.log(`[DEV] WhatsApp (owners) preview:\n${text}\n`);
    }
    return { sent: 0, failed: 0, provider };
  }

  const results = await Promise.allSettled(
    recipients.map((digits) => sendWhatsAppToPhone(digits, text, templateParams))
  );
  let sent = 0;
  let failed = 0;
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value.ok) sent++;
    else failed++;
  }
  return { sent, failed, provider };
}

export function getWhatsAppStatus() {
  const provider = whatsappProvider();
  const recipients = config.whatsapp.ownerTo.map(normalizeWhatsAppDigits).filter(Boolean).length;
  return {
    configured: Boolean(provider && recipients > 0),
    provider,
    recipientCount: recipients,
  };
}
