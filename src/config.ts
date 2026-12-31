import dotenv from 'dotenv';
import os from 'os';
import path from 'path';
dotenv.config({ quiet: true });

const nodeEnv = process.env.NODE_ENV || 'development';
const port = parseInt(process.env.PORT || '3000', 10);
const DEV_SECRET = 'dev-secret-change-me';

/** Address of this machine on the local network, so a phone on the same Wi-Fi can reach it. */
function lanAddress(): string {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const a of addresses || []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) {
        return a.address;
      }
    }
  }
  return 'localhost';
}

function parseTrustProxy(raw: string | undefined): number {
  const v = (raw || '').trim().toLowerCase();
  if (!v || v === '0' || v === 'false') return 0;
  if (v === 'true') return 1;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function buildAllowedOrigins(publicUrl: string): string[] {
  const defaults = [
    'https://www.brugride.be',
    'https://brugride.be',
    'https://app.brugride.be',
  ];
  const fromEnv = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const origins = fromEnv.length ? fromEnv : defaults;
  try {
    const pubOrigin = new URL(publicUrl).origin;
    if (!origins.includes(pubOrigin)) origins.push(pubOrigin);
  } catch {
    // ignore malformed PUBLIC_URL; assertProductionConfig checks it in production
  }
  return Array.from(new Set(origins));
}

const publicUrl = (process.env.PUBLIC_URL || `http://${lanAddress()}:${port}`).replace(/\/+$/, '');

export const config = {
  port,
  nodeEnv,
  isProduction: nodeEnv === 'production',

  /** Where customers open the app. The install QR code points here. */
  publicUrl,
  /** Folder with the exported web app (`npm run build:web` in the mobile repo). */
  webDir: path.resolve(process.env.WEB_DIR || '../brigride-mobile/dist'),
  /** Number of proxies in front of the server (1 on most hosts). */
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  /** Allowed browser origins for CORS on /v1 endpoints. */
  allowedOrigins: buildAllowedOrigins(publicUrl),
  /** Shared secret set by Cloudflare Transform Rule / Worker to block direct origin bypasses in production. */
  originVerifySecret: (process.env.ORIGIN_VERIFY_SECRET || '').trim(),
  /** Cloudflare Turnstile keys (verification is enforced automatically whenever secretKey is set). */
  turnstile: {
    secretKey: (process.env.TURNSTILE_SECRET_KEY || '').trim(),
    siteKey: (process.env.TURNSTILE_SITE_KEY || '').trim(),
  },
  /** Demo mode: sample drivers, and rides that progress on their own. Never real cars. */
  demoRides: process.env.DEMO_RIDES === 'true',
  /**
   * Sign-in emails of the people who run BrugRide. They see every booking,
   * register drivers and decide who drives each ride.
   */
  ownerEmails: (process.env.OWNER_EMAILS || '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  /** Full name of the owner, who also drives. Added as the first driver when the database is set up. */
  ownerName: (process.env.OWNER_NAME || '').trim(),

  geocoderUrl: (process.env.GEOCODER_URL || 'https://photon.komoot.io').replace(/\/+$/, ''),
  /** Driving distance and time between two points (OSRM API). */
  routerUrl: (process.env.ROUTER_URL || 'https://router.project-osrm.org').replace(/\/+$/, ''),

  db: {
    url: process.env.DATABASE_URL || 'postgresql://brugride:brugride@localhost:5432/brugride',
  },

  jwt: {
    secret: process.env.JWT_SECRET || DEV_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN || '30d',
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.EMAIL_FROM || '',
  },

  code: {
    expiryMinutes: parseInt(process.env.CODE_EXPIRY_MINUTES || '10', 10),
    length: 6,
    maxAttempts: 5,
  },

  /** Optional Web Push VAPID keys; when omitted, a pair is generated once and saved in PostgreSQL. */
  push: {
    vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
    vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
    vapidSubject: (process.env.VAPID_SUBJECT || 'mailto:info@brugride.be').trim(),
  },

  /** Optional instant Telegram alerts to the owner/drivers alongside email & Web Push. */
  telegram: {
    botToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
    chatIds: (process.env.TELEGRAM_CHAT_ID || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },

  /**
   * Automatic WhatsApp alerts for new ride requests, cancellations, and driver assignments.
   * Supports BOTH Meta WhatsApp Cloud API and Twilio WhatsApp — auto-activates whichever
   * credentials are set in the environment.
   */
  whatsapp: {
    ownerTo: (process.env.WHATSAPP_OWNER_TO || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    notifyDrivers: process.env.WHATSAPP_NOTIFY_DRIVERS !== 'false',
    ownerEmailAlerts: process.env.OWNER_EMAIL_ALERTS !== 'false',
    meta: {
      token: (process.env.WHATSAPP_META_TOKEN || '').trim(),
      phoneNumberId: (process.env.WHATSAPP_META_PHONE_ID || process.env.WHATSAPP_META_PHONE_NUMBER_ID || '').trim(),
      templateName: (process.env.WHATSAPP_META_TEMPLATE || process.env.WHATSAPP_META_TEMPLATE_NAME || '').trim(),
      templateLang: (process.env.WHATSAPP_META_TEMPLATE_LANG || 'en').trim(),
    },
    twilio: {
      accountSid: (process.env.TWILIO_ACCOUNT_SID || '').trim(),
      authToken: (process.env.TWILIO_AUTH_TOKEN || '').trim(),
      from: (process.env.TWILIO_WHATSAPP_FROM || '').trim(),
    },
  },

  /** Unassigned ASAP app rides older than this are auto-expired so they don't clog Dispatch or lock out riders. */
  rideSearchExpiryMinutes: Math.max(15, parseInt(process.env.RIDE_SEARCH_EXPIRY_MINUTES || '120', 10) || 120),
};

/** Contact details as published on brugride.be. */
export const company = {
  name: 'BrugRide',
  phone: '+32478085673',
  phoneDisplay: '+32 478 08 56 73',
  email: 'info@brugride.be',
  address: 'Stationsplein 1, 8000 Brugge, Belgium',
  website: 'https://www.brugride.be',
};

export const isOwnerEmail = (email: string) => config.ownerEmails.includes(email.trim().toLowerCase());

export const emailConfigured = Boolean(
  config.smtp.host && config.smtp.user && config.smtp.pass && config.smtp.from
);

export const whatsappProvider = (): 'meta' | 'twilio' | null => {
  if (config.whatsapp.meta.token && config.whatsapp.meta.phoneNumberId) return 'meta';
  if (config.whatsapp.twilio.accountSid && config.whatsapp.twilio.authToken && config.whatsapp.twilio.from) return 'twilio';
  return null;
};

/** Refuse to run in production with settings that would be unsafe or broken. */
export function assertProductionConfig() {
  if (!config.isProduction) return;
  const problems: string[] = [];
  if ([DEV_SECRET, 'change-me-to-a-random-secret'].includes(config.jwt.secret) || config.jwt.secret.length < 32) {
    problems.push('JWT_SECRET must be a random value of at least 32 characters');
  }
  if (!emailConfigured) problems.push('SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_FROM are required');
  if (!process.env.PUBLIC_URL?.startsWith('https://')) problems.push('PUBLIC_URL must be an https:// address');
  if (!config.demoRides && !config.ownerEmails.length) {
    problems.push('OWNER_EMAILS is required: without an owner nobody can give a ride to a driver');
  }
  if (Boolean(config.turnstile.siteKey) !== Boolean(config.turnstile.secretKey)) {
    problems.push('TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY must both be set or both be empty');
  }
  if (problems.length) throw new Error(`Invalid production configuration:\n- ${problems.join('\n- ')}`);
}
