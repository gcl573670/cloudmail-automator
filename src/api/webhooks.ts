import { Hono } from 'hono';
import type { AppContext, AppEnv } from '../lib/context';
import { unauthorized, payloadTooLarge } from '../lib/errors';
import { timingSafeEqual, sha256Hex, hmacSign, hmacSignHex } from '../security/crypto';
import { enforceRateLimit, RATE_LIMITS } from '../security/rateLimit';
import {
  normalizeBrevoEvent,
  normalizeMailjetEvent,
  storeWebhookEvent,
  type NormalizedWebhookEvent,
} from '../compliance/webhooks';
import { clientIp, ok } from './helpers';

/**
 * Provider delivery-event webhooks (`/api/webhooks/*`).
 *
 * Verification:
 *   * Brevo  — `X-Signature`: HMAC-SHA256 of the raw body with
 *              `BREVO_WEBHOOK_SECRET` (hex or base64url digest accepted)
 *   * Mailjet — `mj-signature`: SHA-256 hex of `timestamp.secret` with
 *              `MAILJET_WEBHOOK_SECRET`
 *
 * Fail-closed: when the signing secret is not configured or does not match,
 * the request is rejected with 401 — an unverified event is never applied.
 * Stored events are idempotent on `(provider, event_key)`, so provider
 * retries are harmless.
 */
export const webhookRoutes = new Hono<AppEnv>();

const MAX_WEBHOOK_BYTES = 1024 * 1024;

type RawEvent = Record<string, unknown>;

function asEventList(payload: unknown): RawEvent[] {
  if (Array.isArray(payload)) {
    return payload.filter((item): item is RawEvent => Boolean(item) && typeof item === 'object');
  }
  if (payload && typeof payload === 'object') {
    return [payload as RawEvent];
  }
  return [];
}

async function verifyBrevo(
  raw: string,
  signature: string | undefined,
  secret: string,
): Promise<boolean> {
  if (!signature) return false;
  // Both encodings of the SAME keyed HMAC are accepted: hex is what Brevo's
  // docs publish, base64url covers tooling that encodes it differently.
  const hex = await hmacSignHex(secret, raw);
  const b64 = await hmacSign(secret, raw);
  return timingSafeEqual(signature.toLowerCase(), hex) || timingSafeEqual(signature, b64);
}

async function verifyMailjet(
  signature: string | undefined,
  timestamp: string | undefined,
  secret: string,
): Promise<boolean> {
  if (!signature || !timestamp) return false;
  const expected = await sha256Hex(`${timestamp}.${secret}`);
  return timingSafeEqual(signature.toLowerCase(), expected);
}

async function handleWebhook(
  c: AppContext,
  options: {
    provider: string;
    secretName: string;
    verify: (raw: string) => Promise<boolean>;
    normalize: (payload: RawEvent) => NormalizedWebhookEvent | null;
  },
): Promise<Response> {
  await enforceRateLimit(
    c.env.DB,
    `webhook:${options.provider}:${clientIp(c) ?? 'unknown'}`,
    RATE_LIMITS.webhook,
    'Too many webhook deliveries.',
  );

  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > MAX_WEBHOOK_BYTES) {
    throw payloadTooLarge('Webhook payload too large.');
  }

  const secret = (c.env as unknown as Record<string, unknown>)[options.secretName];
  if (typeof secret !== 'string' || secret.length === 0) {
    // Fail closed: without a configured secret nothing can be trusted.
    throw unauthorized('Webhook signing secret is not configured.');
  }

  const signatureValid = await options.verify(raw);
  if (!signatureValid) {
    throw unauthorized('Invalid webhook signature.');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw unauthorized('Webhook payload is not valid JSON.');
  }

  const events = asEventList(payload);
  let stored = 0;
  let duplicates = 0;
  let ignored = 0;

  for (const item of events) {
    const event = options.normalize(item);
    if (!event) {
      ignored += 1;
      continue;
    }
    const result = await storeWebhookEvent(c.env, options.provider, event, true);
    if (result.duplicate) duplicates += 1;
    else stored += 1;
  }

  // Always 200 for a valid signature so providers stop retrying; a replay
  // reports `duplicate: true`.
  return ok(c, {
    received: true,
    stored,
    duplicate: stored === 0 && duplicates > 0,
    duplicates,
    ignored,
  });
}

webhookRoutes.post('/brevo', async (c) =>
  handleWebhook(c, {
    provider: 'brevo',
    secretName: 'BREVO_WEBHOOK_SECRET',
    verify: (raw) =>
      verifyBrevo(raw, c.req.header('x-signature'), readSecret(c.env, 'BREVO_WEBHOOK_SECRET')),
    normalize: (payload) => normalizeBrevoEvent(payload),
  }),
);

webhookRoutes.post('/mailjet', async (c) =>
  handleWebhook(c, {
    provider: 'mailjet',
    secretName: 'MAILJET_WEBHOOK_SECRET',
    verify: (raw) => {
      const secret = readSecret(c.env, 'MAILJET_WEBHOOK_SECRET');
      const headerTimestamp = c.req.header('mj-timestamp') ?? undefined;
      // Mailjet may carry the timestamp in the body instead of a header.
      let bodyTimestamp: string | undefined;
      try {
        const parsed = JSON.parse(raw) as unknown;
        const firstEvent = Array.isArray(parsed) ? parsed[0] : parsed;
        const value = (firstEvent as Record<string, unknown> | null)?.['timestamp'];
        if (value !== undefined && value !== null) bodyTimestamp = String(value);
      } catch {
        /* verified against the header only */
      }
      return verifyMailjet(
        c.req.header('mj-signature') ?? undefined,
        headerTimestamp ?? bodyTimestamp,
        secret,
      );
    },
    normalize: (payload) => normalizeMailjetEvent(payload),
  }),
);

function readSecret(env: AppEnv['Bindings'], name: string): string {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}
