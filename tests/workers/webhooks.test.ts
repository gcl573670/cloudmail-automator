import { beforeAll, describe, expect, it } from 'vitest';
import { processPendingWebhooks } from '../../src/compliance/webhooks';
import { hmacSignHex, sha256Hex } from '../../src/security/crypto';
import { first } from '../../src/database/db';
import {
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  env,
  seedContact,
  type AuthSession,
} from './helpers';

const BREVO_SECRET = 'test-brevo-webhook-secret';
const MAILJET_SECRET = 'test-mailjet-webhook-secret';

async function postJson(path: string, body: string, headers: Record<string, string>) {
  return call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

let session: AuthSession;

describe('webhooks: signature verification and idempotent storage', () => {
  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await seedContact('webhook-target@example.test');
  });

  it('rejects a missing signature with 401', async () => {
    const res = await postJson(
      '/api/webhooks/brevo',
      JSON.stringify({ event: 'delivered', email: 'webhook-target@example.test' }),
      {},
    );
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('rejects a signature computed without the shared secret', async () => {
    const payload = JSON.stringify({
      event: 'delivered',
      email: 'webhook-target@example.test',
    });
    // Plain SHA-256 of the body (no key) must NOT be accepted.
    const forged = await sha256Hex(payload);
    const res = await postJson('/api/webhooks/brevo', payload, { 'x-signature': forged });
    expect(res.status).toBe(401);
  });

  it('rejects a wrong-but-keyed signature', async () => {
    const payload = JSON.stringify({ event: 'delivered', email: 'someone@example.test' });
    const wrong = await hmacSignHex('a-different-secret', payload);
    const res = await postJson('/api/webhooks/brevo', payload, { 'x-signature': wrong });
    expect(res.status).toBe(401);
  });

  it('accepts a valid Brevo signature and stores the event once', async () => {
    const payload = JSON.stringify({
      event: 'delivered',
      email: 'webhook-target@example.test',
      'message-id': 'brevo-msg-1',
      date: Math.floor(Date.now() / 1000),
    });
    const signature = await hmacSignHex(BREVO_SECRET, payload);

    const res = await postJson('/api/webhooks/brevo', payload, { 'x-signature': signature });
    expect(res.status).toBe(200);
    expect(res.body.data.stored).toBe(1);
    expect(res.body.data.duplicate).toBe(false);

    // Replayed delivery: same event_key is stored once, reported as duplicate.
    const replay = await postJson('/api/webhooks/brevo', payload, { 'x-signature': signature });
    expect(replay.status).toBe(200);
    expect(replay.body.data.stored).toBe(0);
    expect(replay.body.data.duplicate).toBe(true);
  });

  it('applies stored events during reconciliation (delivered + hard bounce)', async () => {
    // Hard bounce for the seeded contact.
    const bouncePayload = JSON.stringify({
      event: 'hard_bounce',
      email: 'webhook-target@example.test',
      'message-id': 'brevo-msg-bounce',
      reason: 'mailbox does not exist',
      date: Math.floor(Date.now() / 1000),
    });
    const signature = await hmacSignHex(BREVO_SECRET, bouncePayload);
    const res = await postJson('/api/webhooks/brevo', bouncePayload, { 'x-signature': signature });
    expect(res.status).toBe(200);

    const processed = await processPendingWebhooks(env, 50);
    expect(processed.processed).toBeGreaterThanOrEqual(2);
    expect(processed.failed).toBe(0);

    // The contact is now bounced and permanently suppressed.
    const contact = await first<{ status: string }>(
      env.DB,
      `SELECT status FROM contacts WHERE normalized_email = ?`,
      ['webhook-target@example.test'],
    );
    expect(contact?.status).toBe('bounced');

    const suppression = await first<{ reason: string }>(
      env.DB,
      `SELECT reason FROM suppressions WHERE email = ?`,
      ['webhook-target@example.test'],
    );
    expect(suppression?.reason).toBe('hard_bounce');

    // Delivery logs were written for both events.
    const logs = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM delivery_logs WHERE recipient_email = ?`,
      ['webhook-target@example.test'],
    );
    expect(logs?.n).toBeGreaterThanOrEqual(2);

    // Webhook rows moved out of 'received'.
    const left = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM webhook_events WHERE status = 'received'`,
    );
    expect(left?.n).toBe(0);
  });

  it('accepts a valid Mailjet signature (SHA-256 of timestamp.secret)', async () => {
    const timestamp = 1765000000;
    const payload = JSON.stringify([
      { event: 'delivered', email: 'mailjet@example.test', MessageID: 'mj-1', timestamp },
    ]);
    const signature = await sha256Hex(`${timestamp}.${MAILJET_SECRET}`);

    const res = await call('/api/webhooks/mailjet', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mj-signature': signature,
        'mj-timestamp': String(timestamp),
      },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.stored).toBe(1);
  });

  it('rejects a Mailjet signature with a mismatched timestamp', async () => {
    const payload = JSON.stringify([
      { event: 'delivered', email: 'mailjet2@example.test', MessageID: 'mj-2', timestamp: 1 },
    ]);
    const signature = await sha256Hex(`1.${MAILJET_SECRET}`); // valid for ts=1…

    const res = await call('/api/webhooks/mailjet', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mj-signature': signature,
        'mj-timestamp': '999', // …but presented with a different timestamp
      },
      body: payload,
    });
    expect(res.status).toBe(401);
  });

  it('requires no authentication for webhook delivery (providers cannot log in)', async () => {
    // Sanity: the webhook path must not demand an admin session or CSRF.
    const payload = JSON.stringify({ event: 'open', email: 'nobody@example.test' });
    const signature = await hmacSignHex(BREVO_SECRET, payload);
    const res = await postJson('/api/webhooks/brevo', payload, { 'x-signature': signature });
    expect(res.status).toBe(200);
  });

  it('keeps sessions intact for later assertions', async () => {
    const me = await authed(session, '/api/auth/me');
    expect(me.status).toBe(200);
  });
});
