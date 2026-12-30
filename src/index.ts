import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { assertProductionConfig, company, config, emailConfigured } from './config';
import { runMigrations } from './db/migrate';

import authRoutes from './routes/auth';
import ridesRoutes from './routes/rides';
import paymentsRoutes from './routes/payments';
import placesRoutes from './routes/places';
import safetyRoutes from './routes/safety';
import geoRoutes from './routes/geo';
import ownerRoutes from './routes/owner';
import websiteRoutes from './routes/website';
import pushRoutes from './routes/push';
import { initPush } from './utils/push';
import { publishedRates } from './utils/fare';
import { trackPage } from './track';
import { webApp } from './web';

const app = express();
app.set('trust proxy', config.trustProxy);

// Security
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      // Forcing https would break the app on a local network address
      upgradeInsecureRequests: config.publicUrl.startsWith('https://') ? [] : null,
    },
  },
}));
app.use('/v1', cors({ origin: '*' }));
app.use('/v1', express.json({ limit: '100kb' }));

const limit = (windowMs: number, max: number, message: string) =>
  rateLimit({ windowMs, limit: max, standardHeaders: true, legacyHeaders: false, message: { message } });

// Per address; auth.ts also limits per email, so a shared hotel Wi-Fi is not locked out
app.use('/v1/auth/code', limit(15 * 60_000, 20, 'Too many verification requests. Try again in 15 minutes.'));
app.use('/v1/auth/verify', limit(15 * 60_000, 50, 'Too many attempts. Try again in 15 minutes.'));
// The website's booking and contact forms need no sign-in, so they get a tight limit of their own
// Only accepted bookings and messages count, so a visitor who mistypes a field is not locked out
app.use('/v1/web', rateLimit({
  windowMs: 15 * 60_000, limit: 8, skipFailedRequests: true, standardHeaders: true, legacyHeaders: false,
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
  res.json({ demoRides: config.demoRides, company });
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
app.use('/v1/web', websiteRoutes);
app.use('/v1/push', pushRoutes);
app.use('/v1', (_req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// Public page that shows who is driving a ride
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
    if (config.telegram.botToken && config.telegram.chatIds.length) {
      console.log(`Telegram alerts are ON (${config.telegram.chatIds.length} chat(s)).`);
    }
    if (!emailConfigured) console.log('Email is NOT set up: sign-in codes are printed here instead.');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err.message);
  process.exit(1);
});
