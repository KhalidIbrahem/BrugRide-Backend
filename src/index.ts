import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config';
import { runMigrations } from './db/migrate';

import authRoutes from './routes/auth';
import ridesRoutes from './routes/rides';
import paymentsRoutes from './routes/payments';
import placesRoutes from './routes/places';
import safetyRoutes from './routes/safety';

const app = express();

// Security
app.use(helmet());
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

// Rate limiting
app.use('/v1/auth/code', rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  message: { message: 'Too many verification requests. Try again in 15 minutes.' },
}));

app.use('/v1', rateLimit({
  windowMs: 60_000,
  max: 100,
  message: { message: 'Too many requests. Please slow down.' },
}));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'brugride-api', version: '1.0.0' });
});

// API v1 routes
app.use('/v1/auth', authRoutes);
app.use('/v1/rides', ridesRoutes);
app.use('/v1/payments', paymentsRoutes);
app.use('/v1/places', placesRoutes);
app.use('/v1/safety', safetyRoutes);

// 404
app.use((_req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// Error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ message: 'Internal server error' });
});

async function start() {
  await runMigrations();
  app.listen(config.port, () => {
    console.log(`BrugRide API running on port ${config.port} [${config.nodeEnv}]`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
