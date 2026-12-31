import { pool } from './pool';
import { company, config } from '../config';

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

-- Sample drivers of the first version carried made-up details: mark them as demo data
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;
UPDATE drivers SET is_demo = true
  WHERE license_plate IN ('1-ABC-234', '1-DEF-567', '1-GHI-890', '1-JKL-123', '1-MNO-456') AND NOT is_demo;

-- Real drivers, registered by the owner. Car details may follow later, so they can be empty.
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS is_owner BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS permit_number VARCHAR(50);
ALTER TABLE drivers ALTER COLUMN last_name SET DEFAULT '';
ALTER TABLE drivers ALTER COLUMN vehicle_make SET DEFAULT '';
ALTER TABLE drivers ALTER COLUMN vehicle_model SET DEFAULT '';
ALTER TABLE drivers ALTER COLUMN vehicle_color SET DEFAULT '';
ALTER TABLE drivers ALTER COLUMN license_plate SET DEFAULT '';
ALTER TABLE drivers ALTER COLUMN vehicle_type SET DEFAULT 'sedan';
DROP INDEX IF EXISTS idx_drivers_plate;
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_plate_set ON drivers(license_plate) WHERE license_plate <> '';

-- Vehicle classes now follow the website: sedan, vip, van, eco
UPDATE drivers SET vehicle_type = 'sedan' WHERE vehicle_type IN ('standard', 'comfort');
UPDATE rides SET vehicle_type = 'sedan' WHERE vehicle_type IN ('standard', 'comfort');

-- Rides taken by phone have no app account: the owner enters the customer
ALTER TABLE rides ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE rides ALTER COLUMN pickup_lat DROP NOT NULL;
ALTER TABLE rides ALTER COLUMN pickup_lng DROP NOT NULL;
ALTER TABLE rides ALTER COLUMN dropoff_lat DROP NOT NULL;
ALTER TABLE rides ALTER COLUMN dropoff_lng DROP NOT NULL;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'app';
ALTER TABLE rides ADD COLUMN IF NOT EXISTS customer_name VARCHAR(200);
ALTER TABLE rides ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50);
ALTER TABLE rides ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255);
ALTER TABLE rides ADD COLUMN IF NOT EXISTS note TEXT;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS fixed_route VARCHAR(100);
-- When the customer wants to be picked up. Empty for "as soon as possible".
ALTER TABLE rides ADD COLUMN IF NOT EXISTS pickup_at TIMESTAMPTZ;
-- Secret address of the public "who is driving me" page
ALTER TABLE rides ADD COLUMN IF NOT EXISTS track_token UUID NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS idx_rides_track ON rides(track_token);
CREATE INDEX IF NOT EXISTS idx_ride_shares_token ON ride_shares(share_token);

-- Every driver given to a ride, in order, with the details the customer was shown
CREATE TABLE IF NOT EXISTS ride_driver_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
  driver_id UUID REFERENCES drivers(id) ON DELETE SET NULL,
  driver_name TEXT NOT NULL,
  vehicle TEXT NOT NULL DEFAULT '',
  license_plate TEXT NOT NULL DEFAULT '',
  assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ride_driver_events_ride ON ride_driver_events(ride_id, created_at);

-- Payment happens in the taxi (cash, card or Payconiq), not in the app
UPDATE payment_methods SET label = 'Pay in the taxi' WHERE type = 'cash' AND label = 'Cash';

-- Persistent server settings (such as auto-generated VAPID keys for Web Push)
CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Browser / PWA push notification subscriptions for owners and customers
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_rides_status_created ON rides(status, created_at DESC);

-- Account moderation, immediate JWT revocation, canonical email anti-abuse, and OTP cleanup indexes
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN IF NOT EXISTS canonical_email VARCHAR(255);
UPDATE users
SET canonical_email = CASE
  WHEN split_part(lower(trim(email)), '@', 2) IN ('gmail.com', 'googlemail.com') THEN
    replace(split_part(split_part(lower(trim(email)), '@', 1), '+', 1), '.', '') || '@gmail.com'
  ELSE lower(trim(email))
END
WHERE canonical_email IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_canonical_email ON users(canonical_email);

ALTER TABLE verification_codes ADD COLUMN IF NOT EXISTS canonical_email VARCHAR(255);
UPDATE verification_codes
SET canonical_email = CASE
  WHEN split_part(lower(trim(email)), '@', 2) IN ('gmail.com', 'googlemail.com') THEN
    replace(split_part(split_part(lower(trim(email)), '@', 1), '+', 1), '.', '') || '@gmail.com'
  ELSE lower(trim(email))
END
WHERE canonical_email IS NULL;
CREATE INDEX IF NOT EXISTS idx_verification_expires ON verification_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_verification_canonical ON verification_codes(canonical_email, created_at);

ALTER TABLE rides ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(16);

-- Persistent rate/abuse ledger (NOT cascade-deleted on DELETE /v1/auth/me) keyed by sha256(canonical_email)
CREATE TABLE IF NOT EXISTS abuse_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash VARCHAR(64) NOT NULL,
  event_type VARCHAR(24) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_abuse_events_lookup ON abuse_events(key_hash, event_type, created_at);

-- Driver login email & live GPS telemetry for Uber-style real-time map tracking
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS email VARCHAR(255);
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS current_heading NUMERIC(5,1);
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS current_speed NUMERIC(6,2);
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_email_set
  ON drivers (LOWER(email)) WHERE email IS NOT NULL AND email <> '';
CREATE INDEX IF NOT EXISTS idx_drivers_live_location
  ON drivers (location_updated_at DESC) WHERE is_active = true AND is_demo = false;
`;

// The owner of BrugRide drives himself, so he is the first driver. His name comes from the
// settings file (OWNER_NAME), not from the code; car and number plate are added in the app.
async function seedOwnerDriver() {
  if (!config.ownerName) return;
  const [firstName, ...rest] = config.ownerName.split(/\s+/);
  await pool.query(
    `INSERT INTO drivers (first_name, last_name, phone, is_owner)
     SELECT $1, $2, $3, true
     WHERE NOT EXISTS (SELECT 1 FROM drivers WHERE is_owner)`,
    [firstName, rest.join(' '), company.phone],
  );
}

// Sample drivers for demo mode only. Their phone number is BrugRide's own line,
// so nobody can call a stranger from the app.
const demoDrivers = `
INSERT INTO drivers (first_name, last_name, phone, vehicle_make, vehicle_model, vehicle_color, license_plate, vehicle_type, is_available, is_demo, current_lat, current_lng)
VALUES
  ('Jan', 'De Vries', '+32478085673', 'Tesla', 'Model 3', 'Black', '1-ABC-234', 'eco', true, true, 51.2093, 3.2247),
  ('Pieter', 'Janssen', '+32478085673', 'Mercedes', 'E-Class', 'Silver', '1-DEF-567', 'sedan', true, true, 51.2100, 3.2260),
  ('Sophie', 'Peeters', '+32478085673', 'BMW', '7 Series', 'Black', '1-GHI-890', 'vip', true, true, 51.2080, 3.2230),
  ('Marc', 'Willems', '+32478085673', 'Volkswagen', 'Passat', 'White', '1-JKL-123', 'sedan', true, true, 51.2110, 3.2200),
  ('Eva', 'Claes', '+32478085673', 'Audi', 'A6', 'Dark Blue', '1-MNO-456', 'sedan', true, true, 51.2070, 3.2280)
ON CONFLICT (license_plate) WHERE license_plate <> '' DO UPDATE SET phone = EXCLUDED.phone, is_demo = true;
`;

export async function runMigrations() {
  console.log('Running database migrations...');
  await pool.query(migration);
  await seedOwnerDriver();
  if (config.demoRides) await pool.query(demoDrivers);
  console.log('Migrations complete.');
}
