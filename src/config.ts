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

export const config = {
  port,
  nodeEnv,
  isProduction: nodeEnv === 'production',

  /** Where customers open the app. The install QR code points here. */
  publicUrl: (process.env.PUBLIC_URL || `http://${lanAddress()}:${port}`).replace(/\/+$/, ''),
  /** Folder with the exported web app (`npm run build:web` in the mobile repo). */
  webDir: path.resolve(process.env.WEB_DIR || '../brigride-mobile/dist'),
  /** Number of proxies in front of the server (1 on most hosts). */
  trustProxy: parseInt(process.env.TRUST_PROXY || '0', 10),
  /** Demo mode: sample drivers, and rides that progress on their own. Never real cars. */
  demoRides: (process.env.DEMO_RIDES ?? (nodeEnv === 'production' ? 'false' : 'true')) === 'true',

  geocoderUrl: (process.env.GEOCODER_URL || 'https://photon.komoot.io').replace(/\/+$/, ''),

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
};

export const emailConfigured = Boolean(
  config.smtp.host && config.smtp.user && config.smtp.pass && config.smtp.from
);

/** Refuse to run in production with settings that would be unsafe or broken. */
export function assertProductionConfig() {
  if (!config.isProduction) return;
  const problems: string[] = [];
  if ([DEV_SECRET, 'change-me-to-a-random-secret'].includes(config.jwt.secret) || config.jwt.secret.length < 32) {
    problems.push('JWT_SECRET must be a random value of at least 32 characters');
  }
  if (!emailConfigured) problems.push('SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_FROM are required');
  if (!process.env.PUBLIC_URL?.startsWith('https://')) problems.push('PUBLIC_URL must be an https:// address');
  if (problems.length) throw new Error(`Invalid production configuration:\n- ${problems.join('\n- ')}`);
}
