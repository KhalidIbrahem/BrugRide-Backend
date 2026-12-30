import { Router, Request, Response } from 'express';
import { pool } from '../db/pool';
import { requireAuth, requireOwner } from '../middleware/auth';
import { getVapidPublicKey, sendPushToUser } from '../utils/push';

const router = Router();

const MAX_SUBSCRIPTIONS_PER_USER = 10;

/**
 * Only allow genuine browser Web Push endpoints (FCM, Apple, Mozilla, Windows WNS).
 * Prevents SSRF and prevents redirecting encrypted push payloads to arbitrary hosts.
 */
const ALLOWED_PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
];

function isValidPushEndpoint(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 20 || v.length > 2000) return false;
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    return ALLOWED_PUSH_HOSTS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

const isPushKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9+/_=-]{16,500}$/.test(v.trim());

// GET /push/vapid-public-key
router.get('/vapid-public-key', requireAuth, (_req: Request, res: Response) => {
  res.json({ publicKey: getVapidPublicKey() });
});

// POST /push/subscribe
router.post('/subscribe', requireAuth, async (req: Request, res: Response) => {
  const { endpoint, keys } = req.body ?? {};
  if (!isValidPushEndpoint(endpoint) || !isPushKey(keys?.p256dh) || !isPushKey(keys?.auth)) {
    res.status(400).json({ message: 'Invalid push subscription.' });
    return;
  }

  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth,
           user_agent = EXCLUDED.user_agent,
           updated_at = NOW()`,
    [req.userId, endpoint, keys.p256dh.trim(), keys.auth.trim(), ua]
  );

  // Keep at most MAX_SUBSCRIPTIONS_PER_USER most-recent devices per account
  await pool.query(
    `DELETE FROM push_subscriptions
     WHERE user_id = $1 AND id NOT IN (
       SELECT id FROM push_subscriptions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT $2
     )`,
    [req.userId, MAX_SUBSCRIPTIONS_PER_USER]
  );

  res.status(201).json({ ok: true });
});

// DELETE /push/subscribe
router.delete('/subscribe', requireAuth, async (req: Request, res: Response) => {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) {
    res.status(400).json({ message: 'endpoint is required' });
    return;
  }
  await pool.query(
    'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2',
    [endpoint, req.userId]
  );
  res.json({ ok: true });
});

// POST /push/test — lets the owner verify alerts work on their phone right away
router.post('/test', requireAuth, requireOwner, async (req: Request, res: Response) => {
  const result = await sendPushToUser(req.userId!, {
    title: 'BrugRide Dispatch Alerts Active',
    body: 'New customer ride requests will alert you here immediately.',
    url: '/',
    tag: 'brugride-test',
    requireInteraction: false,
  });
  res.json(result);
});

export default router;
