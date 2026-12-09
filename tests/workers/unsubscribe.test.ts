import { beforeAll, describe, expect, it } from 'vitest';
import { createUnsubscribeToken } from '../../src/compliance/unsubscribe';
import { first, run } from '../../src/database/db';
import {
  addToList,
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  configureSendable,
  env,
  seedContact,
  seedList,
  seedTemplate,
  type AuthSession,
} from './helpers';

let session: AuthSession;

describe('unsubscribe: one-click, idempotency and enforcement', () => {
  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await configureSendable(500);
  });

  async function makeQueuedCampaign(): Promise<{ campaignId: string; contactId: string }> {
    const templateId = await seedTemplate(`Unsub tpl ${Date.now()}`);
    const listId = await seedList(`Unsub list ${Date.now()}`);
    const contactId = await seedContact(`unsub-${Date.now()}@example.test`);
    await addToList(listId, contactId);

    const created = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: `Unsub campaign ${Date.now()}`,
        subject: 'Hello {{first_name}}',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'news@acme.example',
      },
    });
    const campaignId = created.body.data.campaign.id;
    await authed(session, `/api/campaigns/${campaignId}/activate`, { method: 'POST' });
    return { campaignId, contactId };
  }

  it('renders the public unsubscribe page for a valid token', async () => {
    const contactId = await seedContact('landing@example.test');
    const token = await createUnsubscribeToken(env, contactId);

    const res = await call(`/u/${token}`);
    expect(res.status).toBe(200);
    expect(String(res.headers.get('content-type'))).toContain('text/html');
    expect(String(res.body)).toContain('landing@example.test');
    expect(String(res.body)).toContain('Unsubscribe me');
  });

  it('shows an honest error page for a tampered token', async () => {
    const res = await call('/u/not-a-real-token');
    expect(res.status).toBe(200);
    expect(String(res.body)).toContain('invalid or has expired');
  });

  it('unsubscribes via the JSON API and stops queued work immediately', async () => {
    const { campaignId, contactId } = await makeQueuedCampaign();
    const token = await createUnsubscribeToken(env, contactId);

    const res = await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, reason: 'too many emails' }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.unsubscribed).toBe(true);
    expect(res.body.data.email).toBeTruthy();

    // Contact status, suppression and queued recipients all updated.
    const contact = await first<{ status: string }>(
      env.DB,
      `SELECT status FROM contacts WHERE id = ?`,
      [contactId],
    );
    expect(contact?.status).toBe('unsubscribed');

    const suppression = await first<{ reason: string }>(
      env.DB,
      `SELECT reason FROM suppressions WHERE contact_id = ?`,
      [contactId],
    );
    expect(suppression?.reason).toBe('unsubscribe');

    const recipient = await first<{ status: string; skip_reason: string }>(
      env.DB,
      `SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(recipient?.status).toBe('skipped');
    expect(recipient?.skip_reason).toBe('unsubscribed');

    // Consent trail written.
    const consent = await first<{ action: string }>(
      env.DB,
      `SELECT action FROM consent_records WHERE contact_id = ? ORDER BY created_at DESC`,
      [contactId],
    );
    expect(consent?.action).toBe('unsubscribed');
  });

  it('is idempotent: repeating the request succeeds without re-processing', async () => {
    const contactId = await seedContact('repeat@example.test');
    const token = await createUnsubscribeToken(env, contactId);

    const firstRes = await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.data.alreadyUnsubscribed).toBeFalsy();

    const secondRes = await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(secondRes.status).toBe(200);
    expect(secondRes.body.data.unsubscribed).toBe(true);
    expect(secondRes.body.data.alreadyUnsubscribed).toBe(true);
  });

  it('supports the RFC 8058 one-click form body', async () => {
    const contactId = await seedContact('oneclick@example.test');
    const token = await createUnsubscribeToken(env, contactId);

    const res = await call(`/api/unsubscribe?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.unsubscribed).toBe(true);
  });

  it('rejects an invalid or expired token with 422', async () => {
    const res = await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'garbage.token' }),
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it('prevents a CSV import from resurrecting an unsubscribed address', async () => {
    const contactId = await seedContact('zombie@example.test');
    const token = await createUnsubscribeToken(env, contactId);
    await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });

    const importRes = await authed(session, '/api/contacts/import', {
      method: 'POST',
      body: {
        csv: 'email\nzombie@example.test\n',
        consent: { source: 'csv_import', confirmed: true },
      },
    });
    expect(importRes.status).toBe(201);
    expect(importRes.body.data.suppressed).toBe(1);
    expect(importRes.body.data.imported).toBe(0);

    // Still unsubscribed and still suppressed.
    const contact = await first<{ status: string }>(
      env.DB,
      `SELECT status FROM contacts WHERE normalized_email = ?`,
      ['zombie@example.test'],
    );
    expect(contact?.status).toBe('unsubscribed');
    const sup = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM suppressions WHERE email = ?`,
      ['zombie@example.test'],
    );
    expect(sup?.n).toBe(1);
  });

  it('cannot be bypassed by directly flipping status without consent', async () => {
    const contactId = await seedContact('flip@example.test');
    const token = await createUnsubscribeToken(env, contactId);
    await call('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });

    const noConsent = await authed(session, `/api/contacts/${contactId}`, {
      method: 'PATCH',
      body: { status: 'subscribed' },
    });
    expect(noConsent.status).toBe(422);

    const withConsent = await authed(session, `/api/contacts/${contactId}`, {
      method: 'PATCH',
      body: { status: 'subscribed', consent: { source: 'manual', confirmed: true } },
    });
    // Suppression outranks consent: still blocked with 409.
    expect(withConsent.status).toBe(409);
  });

  it('cleans up suppression overrides only for soft reasons', async () => {
    const contactId = await seedContact('soft-reason@example.test');
    await run(
      env.DB,
      `INSERT INTO suppressions (id, email, reason, contact_id, source, detail, created_at)
       VALUES (?, 'soft-reason@example.test', 'manual', ?, 'test', NULL, ?)`,
      [`soft-${Date.now()}`, contactId, new Date().toISOString()],
    );

    const remove = await authed(session, `/api/contacts/${contactId}/suppression`, {
      method: 'DELETE',
    });
    expect(remove.status).toBe(200);

    const left = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM suppressions WHERE contact_id = ?`,
      [contactId],
    );
    expect(left?.n).toBe(0);
  });
});
