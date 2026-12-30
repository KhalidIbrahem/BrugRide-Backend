import { Pool } from 'pg';
import { config } from '../config';

export const pool = new Pool({
  connectionString: config.db.url,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  options: '-c statement_timeout=10000',
});

pool.on('error', (err) => {
  console.error('Unexpected database pool error', err);
});
