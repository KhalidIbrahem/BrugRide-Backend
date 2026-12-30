import crypto from 'crypto';
import net from 'net';
import type { Request } from 'express';
import { config } from '../config';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function getAllowedHostnames(): Set<string> {
  const hosts = new Set<string>();
  for (const origin of config.allowedOrigins) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // ignore invalid origin
    }
  }
  if (!config.isProduction) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
  }
  return hosts;
}

/** Constant-time check for the Cloudflare -> origin shared header (`x-origin-verify`). */
export function hasValidOriginSecret(req: Request): boolean {
  const expected = config.originVerifySecret;
  if (!expected) return false;
  const received = req.headers['x-origin-verify'];
  if (typeof received !== 'string' || !received) return false;
  const a = crypto.createHash('sha256').update(received).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Returns the real client IP safely: trusts `cf-connecting-ip` ONLY when
 * `ORIGIN_VERIFY_SECRET` is configured and matched on the request, otherwise `req.ip`.
 */
export function getClientIp(req: Request): string {
  if (config.originVerifySecret && hasValidOriginSecret(req)) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && net.isIP(cfIp.trim())) {
      return cfIp.trim();
    }
  }
  return req.ip || '127.0.0.1';
}

export type TurnstileResult = {
  ok: boolean;
  skipped?: boolean;
  codes?: string[];
};

/**
 * Verifies a Cloudflare Turnstile token, including hostname and optional action binding.
 * When `TURNSTILE_SECRET_KEY` is not set, verification is skipped so local development works.
 */
export async function verifyTurnstile(
  token: unknown,
  remoteIp?: string,
  expectedAction?: string,
): Promise<TurnstileResult> {
  if (!config.turnstile.secretKey) {
    return { ok: true, skipped: true };
  }

  if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
    return { ok: false, codes: ['missing-input-response'] };
  }

  try {
    const body = new URLSearchParams({
      secret: config.turnstile.secretKey,
      response: token.trim(),
    });
    if (remoteIp) body.set('remoteip', remoteIp);

    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) {
      return { ok: false, codes: [`http-${res.status}`] };
    }

    const data = (await res.json()) as {
      success?: boolean;
      hostname?: unknown;
      action?: unknown;
      'error-codes'?: unknown;
    };

    if (data?.success !== true) {
      return {
        ok: false,
        codes: Array.isArray(data?.['error-codes']) ? data['error-codes'].map(String) : ['verify-failed'],
      };
    }

    const allowedHosts = getAllowedHostnames();
    const hostname = typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : '';
    if (!hostname || !allowedHosts.has(hostname)) {
      return { ok: false, codes: ['hostname-mismatch'] };
    }

    if (expectedAction && typeof data.action === 'string' && data.action.trim() && data.action.trim() !== expectedAction) {
      return { ok: false, codes: ['action-mismatch'] };
    }

    return { ok: true };
  } catch (err: any) {
    console.error('Turnstile verification error:', err?.name || err?.message);
    return { ok: false, codes: ['network-error'] };
  }
}
