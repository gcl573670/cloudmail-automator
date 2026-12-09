import type { Env } from '../env';
import { first, run } from '../database/db';
import { nowIso } from '../lib/ids';
import { signValue, verifySignedValue } from '../security/crypto';
import { markUnsubscribed } from './consent';
import { normalizeEmail } from '../lib/email';

/** Unsubscribe tokens stay valid for 30 days. */
export const UNSUBSCRIBE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Builds the signed token embedded in every marketing email.
 * Payload: `<contactId>.<expiryEpochMs>`.
 */
export async function createUnsubscribeToken(
  env: Env,
  contactId: string,
  now: number = Date.now(),
): Promise<string> {
  const payload = `${contactId}.${now + UNSUBSCRIBE_TOKEN_TTL_MS}`;
  return signValue(env.SESSION_SECRET ?? '', payload);
}

export interface UnsubscribeTokenPayload {
  contactId: string;
  expiresAt: number;
  valid: boolean;
}

export async function verifyUnsubscribeToken(
  env: Env,
  token: string,
  now: number = Date.now(),
): Promise<UnsubscribeTokenPayload> {
  const payload = await verifySignedValue(env.SESSION_SECRET ?? '', token);
  if (!payload) {
    return { contactId: '', expiresAt: 0, valid: false };
  }
  const [contactId, expiry] = payload.split('.');
  const expiresAt = Number.parseInt(expiry ?? '', 10);
  if (!contactId || !Number.isFinite(expiresAt)) {
    return { contactId: '', expiresAt: 0, valid: false };
  }
  if (expiresAt <= now) {
    return { contactId, expiresAt, valid: false };
  }
  return { contactId, expiresAt, valid: true };
}

export interface UnsubscribeResult {
  ok: boolean;
  email?: string;
  alreadyUnsubscribed?: boolean;
  reason?: 'invalid_token' | 'not_found';
}

/**
 * Processes an unsubscribe request.
 *
 * Effects (all idempotent):
 *   1. contact status -> `unsubscribed`
 *   2. suppression row with reason `unsubscribe`
 *   3. consent history row
 *   4. pending/queued campaign recipients for that contact are skipped so an
 *      in-flight campaign cannot deliver after the request.
 */
export async function processUnsubscribe(
  env: Env,
  input: {
    contactId?: string;
    email?: string;
    source: string;
    reason?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<UnsubscribeResult> {
  let contactId = input.contactId ?? '';

  if (!contactId && input.email) {
    const row = await first<{ id: string }>(
      env.DB,
      `SELECT id FROM contacts WHERE normalized_email = ?`,
      [normalizeEmail(input.email)],
    );
    if (!row) {
      return { ok: false, reason: 'not_found' };
    }
    contactId = row.id;
  }

  if (!contactId) {
    return { ok: false, reason: 'invalid_token' };
  }

  const result = await markUnsubscribed(env.DB, contactId, {
    source: input.source,
    reason: input.reason,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  });

  if (!result.email) {
    return { ok: false, reason: 'not_found' };
  }

  // Stop anything still queued for this recipient.
  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'skipped',
            skip_reason = 'unsubscribed',
            updated_at = ?
      WHERE contact_id = ? AND status IN ('pending', 'sending')`,
    [nowIso(), contactId],
  );

  return {
    ok: true,
    email: result.email,
    alreadyUnsubscribed: !result.changed,
  };
}

/**
 * RFC 2369 `List-Unsubscribe` / `List-Unsubscribe-Post` header value.
 * One-click (RFC 8058) is supported by advertising the POST form.
 */
export function buildListUnsubscribeHeader(appUrl: string, token: string): string {
  const url = `${appUrl.replace(/\/$/, '')}/api/unsubscribe`;
  return `<${url}?token=${encodeURIComponent(token)}>; rel=one-click`;
}
