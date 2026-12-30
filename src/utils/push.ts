import webpush from 'web-push';
import { pool } from '../db/pool';
import { config } from '../config';

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  rideId?: string;
  requireInteraction?: boolean;
};

type SubRow = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

let vapidPublicKey: string | null = null;
let ready = false;

/**
 * Configures Web Push VAPID credentials. Uses env vars when set; otherwise generates a pair
 * once and persists it in `app_settings` so deployments work without manual key setup.
 */
export async function initPush(): Promise<void> {
  let publicKey = config.push.vapidPublicKey;
  let privateKey = config.push.vapidPrivateKey;

  if (!publicKey || !privateKey) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Prevent concurrent boots from generating mismatched keypairs
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('brugride_vapid_keys'))`);
      const { rows } = await client.query(
        `SELECT key, value FROM app_settings WHERE key IN ('vapid_public_key', 'vapid_private_key')`
      );
      const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      if (map.vapid_public_key && map.vapid_private_key) {
        publicKey = map.vapid_public_key;
        privateKey = map.vapid_private_key;
      } else {
        const generated = webpush.generateVAPIDKeys();
        publicKey = generated.publicKey;
        privateKey = generated.privateKey;
        await client.query(
          `INSERT INTO app_settings (key, value) VALUES ('vapid_public_key', $1), ('vapid_private_key', $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [publicKey, privateKey]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  webpush.setVapidDetails(config.push.vapidSubject, publicKey, privateKey);
  vapidPublicKey = publicKey;
  ready = true;
}

export const getVapidPublicKey = () => vapidPublicKey;
export const isPushReady = () => ready;

async function sendToRows(rows: SubRow[], payload: PushPayload) {
  if (!ready || !rows.length) return { sent: 0, failed: 0, removed: 0 };

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || '/',
    tag: payload.tag || 'brugride',
    rideId: payload.rideId,
    requireInteraction: payload.requireInteraction ?? false,
  });

  let sent = 0;
  let failed = 0;
  const staleIds: string[] = [];

  await Promise.allSettled(
    rows.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          { TTL: 300, urgency: 'high' }
        );
        sent++;
      } catch (err: any) {
        const status = err?.statusCode;
        if (status === 404 || status === 410) {
          staleIds.push(sub.id);
        } else {
          failed++;
          console.error('Web Push delivery failed:', {
            statusCode: status,
            message: err?.message,
            body: typeof err?.body === 'string' ? err.body.slice(0, 200) : undefined,
          });
        }
      }
    })
  );

  if (staleIds.length) {
    await pool.query('DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])', [staleIds]).catch(() => {});
  }

  return { sent, failed, removed: staleIds.length };
}

/** Sends a high-priority Web Push notification to all subscribed owner devices. */
export async function sendPushToOwners(payload: PushPayload) {
  if (!ready || !config.ownerEmails.length) return { sent: 0, failed: 0, removed: 0 };
  const { rows } = await pool.query<SubRow>(
    `SELECT ps.id, ps.endpoint, ps.p256dh, ps.auth
     FROM push_subscriptions ps
     JOIN users u ON u.id = ps.user_id
     WHERE LOWER(u.email) = ANY($1::text[])`,
    [config.ownerEmails]
  );
  return sendToRows(rows, payload);
}

/** Sends a Web Push notification to all subscribed devices of a specific user. */
export async function sendPushToUser(userId: string, payload: PushPayload) {
  if (!ready) return { sent: 0, failed: 0, removed: 0 };
  const { rows } = await pool.query<SubRow>(
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1`,
    [userId]
  );
  return sendToRows(rows, payload);
}
