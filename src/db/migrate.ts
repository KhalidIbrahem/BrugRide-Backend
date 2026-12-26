import { pool } from './pool';
import { config } from '../config';

const migration = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Users
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  first_name VARCHAR(100) NOT NULL DEFAULT '',
  last_name VARCHAR(100) NOT NULL DEFAULT '',
  phone VARCHAR(50),
  avatar_url TEXT,
  rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
  total_rides INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Email verification codes
CREATE TABLE IF NOT EXISTS verification_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL DEFAULT gen_random_uuid(),
  email VARCHAR(255) NOT NULL,
  code VARCHAR(10) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_verification_session ON verification_codes(session_id);

-- Drivers
CREATE TABLE IF NOT EXISTS drivers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  phone VARCHAR(50) NOT NULL,
  avatar_url TEXT,
  rating NUMERIC(3,2) NOT NULL DEFAULT 5.00,
  total_rides INTEGER NOT NULL DEFAULT 0,
  vehicle_make VARCHAR(100) NOT NULL,
  vehicle_model VARCHAR(100) NOT NULL,
  vehicle_color VARCHAR(50) NOT NULL,
  license_plate VARCHAR(20) NOT NULL,
  vehicle_type VARCHAR(20) NOT NULL DEFAULT 'standard',
  is_available BOOLEAN NOT NULL DEFAULT true,
  current_lat NUMERIC(10,7),
  current_lng NUMERIC(10,7),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Rides
CREATE TABLE IF NOT EXISTS rides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  driver_id UUID REFERENCES drivers(id),
  pickup_lat NUMERIC(10,7) NOT NULL,
  pickup_lng NUMERIC(10,7) NOT NULL,
  pickup_address TEXT NOT NULL,
  pickup_name TEXT,
  dropoff_lat NUMERIC(10,7) NOT NULL,
  dropoff_lng NUMERIC(10,7) NOT NULL,
  dropoff_address TEXT NOT NULL,
  dropoff_name TEXT,
  vehicle_type VARCHAR(20) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'searching',
  fare NUMERIC(10,2) NOT NULL DEFAULT 0,
  currency VARCHAR(5) NOT NULL DEFAULT 'EUR',
  distance NUMERIC(10,2) NOT NULL DEFAULT 0,
  duration INTEGER NOT NULL DEFAULT 0,
  rating SMALLINT,
  rating_comment TEXT,
  cancel_reason TEXT,
  payment_method_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_rides_user ON rides(user_id);
CREATE INDEX IF NOT EXISTS idx_rides_driver ON rides(driver_id);
CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status);

-- Payment methods
CREATE TABLE IF NOT EXISTS payment_methods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(20) NOT NULL,
  label VARCHAR(100) NOT NULL,
  last4 VARCHAR(4),
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payments_user ON payment_methods(user_id);

-- Saved places
CREATE TABLE IF NOT EXISTS saved_places (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  icon VARCHAR(20) NOT NULL DEFAULT 'star',
  location_lat NUMERIC(10,7) NOT NULL,
  location_lng NUMERIC(10,7) NOT NULL,
  location_address TEXT NOT NULL,
  location_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_places_user ON saved_places(user_id);

-- Emergency contacts
CREATE TABLE IF NOT EXISTS emergency_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  phone VARCHAR(50) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_emergency_user ON emergency_contacts(user_id);

-- SOS events
CREATE TABLE IF NOT EXISTS sos_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ride_id UUID NOT NULL REFERENCES rides(id),
  user_id UUID NOT NULL REFERENCES users(id),
  triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Ride share links
CREATE TABLE IF NOT EXISTS ride_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ride_id UUID NOT NULL REFERENCES rides(id),
  user_id UUID NOT NULL REFERENCES users(id),
  share_token UUID NOT NULL DEFAULT gen_random_uuid(),
  contacts TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Verification codes: hashed, with a limited number of guesses
ALTER TABLE verification_codes ALTER COLUMN code TYPE VARCHAR(64);
ALTER TABLE verification_codes ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_verification_email ON verification_codes(email, created_at);

-- Let an account be deleted together with its rides
ALTER TABLE sos_events DROP CONSTRAINT IF EXISTS sos_events_ride_id_fkey,
  ADD CONSTRAINT sos_events_ride_id_fkey FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE;
ALTER TABLE sos_events DROP CONSTRAINT IF EXISTS sos_events_user_id_fkey,
  ADD CONSTRAINT sos_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE ride_shares DROP CONSTRAINT IF EXISTS ride_shares_ride_id_fkey,
  ADD CONSTRAINT ride_shares_ride_id_fkey FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE;
ALTER TABLE ride_shares DROP CONSTRAINT IF EXISTS ride_shares_user_id_fkey,
  ADD CONSTRAINT ride_shares_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

-- Earlier versions inserted the sample drivers again on every start: merge the copies
UPDATE rides r SET driver_id = k.keep FROM (
  SELECT id, first_value(id) OVER (PARTITION BY license_plate ORDER BY created_at, id) AS keep FROM drivers
) k WHERE r.driver_id = k.id AND k.id <> k.keep;
DELETE FROM drivers WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY license_plate ORDER BY created_at, id) AS n FROM drivers
  ) d WHERE n > 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_plate ON drivers(license_plate);
`;

// Sample drivers for demo mode. Their phone number is BrugRide's own line,
// so nobody can call a stranger from the app.
const demoDrivers = `
INSERT INTO drivers (first_name, last_name, phone, vehicle_make, vehicle_model, vehicle_color, license_plate, vehicle_type, is_available, current_lat, current_lng)
VALUES
  ('Jan', 'De Vries', '+32478085673', 'Tesla', 'Model 3', 'Black', '1-ABC-234', 'standard', true, 51.2093, 3.2247),
  ('Pieter', 'Janssen', '+32478085673', 'Mercedes', 'E-Class', 'Silver', '1-DEF-567', 'comfort', true, 51.2100, 3.2260),
  ('Sophie', 'Peeters', '+32478085673', 'BMW', '7 Series', 'Black', '1-GHI-890', 'vip', true, 51.2080, 3.2230),
  ('Marc', 'Willems', '+32478085673', 'Volkswagen', 'Passat', 'White', '1-JKL-123', 'standard', true, 51.2110, 3.2200),
  ('Eva', 'Claes', '+32478085673', 'Audi', 'A6', 'Dark Blue', '1-MNO-456', 'comfort', true, 51.2070, 3.2280)
ON CONFLICT (license_plate) DO UPDATE SET phone = EXCLUDED.phone;
`;

export async function runMigrations() {
  console.log('Running database migrations...');
  await pool.query(migration);
  if (config.demoRides) await pool.query(demoDrivers);
  console.log('Migrations complete.');
}
