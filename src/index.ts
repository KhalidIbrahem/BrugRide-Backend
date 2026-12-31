import express from 'express';
import path from 'path';
import cors from 'cors';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { assertProductionConfig, company, config, emailConfigured, whatsappProvider } from './config';
import { runMigrations } from './db/migrate';

import authRoutes from './routes/auth';
import ridesRoutes from './routes/rides';
import paymentsRoutes from './routes/payments';
import placesRoutes from './routes/places';
import safetyRoutes from './routes/safety';
import geoRoutes from './routes/geo';
import ownerRoutes from './routes/owner';
import driverRoutes from './routes/driver';
import websiteRoutes from './routes/website';
import pushRoutes from './routes/push';
import { initPush } from './utils/push';
import { publishedRates } from './utils/fare';
import { getClientIp, hasValidOriginSecret } from './utils/turnstile';
import { trackPage } from './track';
import { webApp } from './web';

const app = express();
app.set('trust proxy', config.trustProxy);

// Security headers & CSP (allows Cloudflare Turnstile + CartoDB/OSM map tiles only)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://challenges.cloudflare.com'],
      frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
      connectSrc: ["'self'", 'https://challenges.cloudflare.com'],
      imgSrc: ["'self'", 'data:', 'https://*.basemaps.cartocdn.com', 'https://tile.openstreetmap.org'],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      // Forcing https would break the app on a local network address
      upgradeInsecureRequests: config.publicUrl.startsWith('https://') ? [] : null,
    },
  },
}));

// In production behind Cloudflare, reject direct-to-origin bypasses when ORIGIN_VERIFY_SECRET is set
if (config.isProduction && config.originVerifySecret) {
  app.use((req, res, next) => {
    if (req.path === '/health') return next();
    if (!hasValidOriginSecret(req)) {
      res.status(403).json({ message: 'Forbidden' });
      return;
    }
    next();
  });
}

const DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/;

function isAllowedOrigin(origin: string): boolean {
  if (config.allowedOrigins.includes(origin)) return true;
  if (!config.isProduction && DEV_ORIGIN_RE.test(origin)) return true;
  return false;
}

app.use('/v1', cors({
  origin: (origin, callback) => {
    // Allow requests without an Origin header (native mobile apps, health checks, server requests)
    if (!origin) return callback(null, true);
    if (isAllowedOrigin(origin)) return callback(null, true);
    return callback(null, false);
  },
}));
app.use('/v1', express.json({ limit: '100kb' }));

const rateLimitKey = (req: express.Request): string => ipKeyGenerator(getClientIp(req));

const limit = (windowMs: number, max: number, message: string) =>
  rateLimit({
    windowMs,
    limit: max,
    keyGenerator: rateLimitKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message },
  });

// Per address; auth.ts also limits per canonical email, so a shared hotel Wi-Fi is not locked out
app.use('/v1/auth/code', limit(15 * 60_000, 10, 'Too many verification requests. Try again in 15 minutes.'));
app.use('/v1/auth/verify', limit(15 * 60_000, 50, 'Too many attempts. Try again in 15 minutes.'));
app.use('/v1/geo', limit(60_000, 30, 'Too many address lookups. Please slow down.'));
app.use('/v1/rides/estimate', limit(60_000, 20, 'Too many fare requests. Please slow down.'));
app.use('/v1/rides/route-preview', limit(60_000, 30, 'Too many route lookups. Please slow down.'));
// Strict IP-level limits on ride creation and cancellation (non-POST requests skipped)
app.post('/v1/rides', rateLimit({
  windowMs: 60 * 60_000,
  limit: 6,
  skip: (req) => req.method !== 'POST',
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: `Too many ride requests from this connection. Please call BrugRide: ${company.phoneDisplay}.` },
}));
app.post('/v1/rides/:id/cancel', rateLimit({
  windowMs: 60 * 60_000,
  limit: 6,
  skip: (req) => req.method !== 'POST',
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: `Too many cancellations from this connection. Please call BrugRide: ${company.phoneDisplay}.` },
}));
// Website booking & contact forms: burst limit on ALL requests + tighter limit on accepted ones
app.use('/v1/web', limit(15 * 60_000, 20, `Too many requests from this connection. Please call ${company.phoneDisplay}.`));
app.use('/v1/web', rateLimit({
  windowMs: 15 * 60_000,
  limit: 8,
  skipFailedRequests: true,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: `Too many requests from this connection. Please call ${company.phoneDisplay}.` },
}));
app.use('/v1', limit(60_000, 200, 'Too many requests. Please slow down.'));
app.use('/track', limit(60_000, 60, 'Too many requests. Please slow down.'));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'brugride-api', version: '1.0.0' });
});

// What the app needs to know before sign-in
app.get('/v1/config', (_req, res) => {
  res.json({
    demoRides: config.demoRides,
    company,
    turnstileSiteKey: config.turnstile.siteKey || null,
  });
});

// Vehicle classes and fixed rates, as published on brugride.be
app.get('/v1/rates', (_req, res) => {
  res.json(publishedRates());
});

// API v1 routes
app.use('/v1/auth', authRoutes);
app.use('/v1/rides', ridesRoutes);
app.use('/v1/payments', paymentsRoutes);
app.use('/v1/places', placesRoutes);
app.use('/v1/safety', safetyRoutes);
app.use('/v1/geo', geoRoutes);
app.use('/v1/owner', ownerRoutes);
app.use('/v1/driver', driverRoutes);
app.use('/v1/web', websiteRoutes);
app.use('/v1/push', pushRoutes);
app.use('/v1', (_req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// Self-hosted Leaflet assets for the public /track/:token live map (zero external script CDN)
const leafletDist = path.dirname(require.resolve('leaflet/dist/leaflet.js'));
app.use('/vendor/leaflet', express.static(leafletDist, {
  maxAge: '30d',
  immutable: true,
}));

// Public page that shows who is driving a ride + live map
app.use(trackPage());

// Customer app + install page
app.use(webApp());

app.use((_req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// Error handler
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err.status >= 400 && err.status < 500) {
    res.status(err.status).json({ message: 'Invalid request' });
    return;
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ message: 'Internal server error' });
});

async function start() {
  assertProductionConfig();
  await runMigrations();
  await initPush();
  app.listen(config.port, () => {
    console.log(`BrugRide API running on port ${config.port} [${config.nodeEnv}]`);
    console.log(`Install page with QR code: ${config.publicUrl}/install`);
    if (config.demoRides) console.log('Demo rides are ON: drivers and trips are simulated.');
    else if (config.ownerEmails.length) console.log(`Bookings go to the owner: ${config.ownerEmails.join(', ')}`);
    else console.log('OWNER_EMAILS is NOT set: nobody can give rides to a driver. Add it to .env.');
    console.log('Web Push notifications are READY.');
    const wa = whatsappProvider();
    if (wa && config.whatsapp.ownerTo.length) {
      console.log(`WhatsApp alerts are ON via ${wa} (${config.whatsapp.ownerTo.length} owner recipient(s)).`);
    } else {
      console.log('WhatsApp alerts are NOT configured yet (add Meta WhatsApp Cloud API or Twilio env vars + WHATSAPP_OWNER_TO).');
    }
    if (config.telegram.botToken && config.telegram.chatIds.length) {
      console.log(`Telegram alerts are ON (${config.telegram.chatIds.length} chat(s)).`);
    }
    if (config.isProduction && !config.turnstile.secretKey) {
      console.warn('WARNING: TURNSTILE_SECRET_KEY is not set; Turnstile bot verification is disabled.');
    }
    if (config.isProduction && !config.originVerifySecret) {
      console.warn('WARNING: ORIGIN_VERIFY_SECRET is not set; direct origin requests are not blocked.');
    }
    if (!emailConfigured) console.log('Email is NOT set up: sign-in codes are printed here instead.');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
