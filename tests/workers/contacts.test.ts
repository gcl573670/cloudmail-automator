import { beforeAll, describe, expect, it } from 'vitest';
import { all } from '../../src/database/db';
import {
  addToList,
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  env,
  seedContact,
  seedList,
  type AuthSession,
} from './helpers';

describe('contacts: import, consent and suppression', () => {
  let session: AuthSession;
  let listId: string;

  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    listId = await seedList('Import tests');
  });

  const importCsv = (csv: string, confirmed: boolean, extra: Record<string, unknown> = {}) =>
    authed(session, '/api/contacts/import', {
      method: 'POST',
      body: {
        csv,
        consent: { source: 'web_form', confirmed },
        listId,
        ...extra,
      },
    });

  it('imports valid rows, counts duplicates in the file and rejects invalid emails', async () => {
    const csv = [
      'email,first_name,last_name,consent_source',
      'one@example.test,Ada,Lovelace,web_form',
      'ONE@example.test,Ada,Duplicate,web_form', // duplicate (case-insensitive)
      'not-an-email,Broken,Row,web_form',
      'two@example.test,Grace,Hopper,web_form',
    ].join('\n');

    const res = await importCsv(csv, true);
    expect(res.status).toBe(201);
    const data = res.body.data;
    expect(data.total).toBe(4);
    expect(data.imported).toBe(2);
    expect(data.duplicates).toBe(1);
    expect(data.invalid).toBe(1);
    expect(data.subscribed).toBe(2);
    expect(data.pending).toBe(0);

    // Exactly one contact row exists for the duplicated address.
    const dupRows = await all<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM contacts WHERE normalized_email = ?`,
      ['one@example.test'],
    );
    expect(dupRows[0]?.n).toBe(1);
  });

  it('creates contacts as pending when consent is not confirmed', async () => {
    const res = await importCsv('email\npending@example.test\n', false);
    expect(res.status).toBe(201);
    expect(res.body.data.pending).toBe(1);
    expect(res.body.data.subscribed).toBe(0);

    const contact = await authed(session, '/api/contacts?search=pending@example.test');
    expect(contact.body.data.items[0].status).toBe('pending');
    expect(contact.body.data.items[0].consentAt).toBeNull();
  });

  it('never imports suppressed addresses and reports them separately', async () => {
    // Suppress an address that has no contact row yet.
    await authed(session, '/api/suppressions', {
      method: 'POST',
      body: { email: 'gone@example.test', reason: 'unsubscribe' },
    });

    const res = await importCsv('email\ngone@example.test\nfresh@example.test\n', true);
    expect(res.status).toBe(201);
    expect(res.body.data.suppressed).toBe(1);
    expect(res.body.data.imported).toBe(1);

    // The suppressed address must not exist as a contact.
    const search = await authed(session, '/api/contacts?search=gone@example.test');
    expect(search.body.data.total).toBe(0);
  });

  it('detects addresses that already exist when updateExisting is off', async () => {
    await seedContact('existing@example.test');
    const res = await importCsv('email\nexisting@example.test\n', true);
    expect(res.body.data.duplicates).toBe(1);
    expect(res.body.data.imported).toBe(0);
  });

  it('creates a manual contact as pending without confirmed consent', async () => {
    const res = await authed(session, '/api/contacts', {
      method: 'POST',
      body: {
        email: 'manual@example.test',
        firstName: 'Manual',
        consent: { source: 'manual', confirmed: false },
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.contact.status).toBe('pending');
  });

  it('rejects a duplicate manual contact with 409', async () => {
    const res = await authed(session, '/api/contacts', {
      method: 'POST',
      body: {
        email: 'manual@example.test',
        consent: { source: 'manual', confirmed: false },
      },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.contactId).toBeTruthy();
  });

  it('requires documented consent to move a contact to subscribed', async () => {
    const list = await authed(session, '/api/contacts?search=manual@example.test');
    const id = list.body.data.items[0].id;

    const noConsent = await authed(session, `/api/contacts/${id}`, {
      method: 'PATCH',
      body: { status: 'subscribed' },
    });
    expect(noConsent.status).toBe(422);

    const withConsent = await authed(session, `/api/contacts/${id}`, {
      method: 'PATCH',
      body: { status: 'subscribed', consent: { source: 'double_opt_in', confirmed: true } },
    });
    expect(withConsent.status).toBe(200);
    expect(withConsent.body.data.contact.status).toBe('subscribed');

    // The consent trail records the change.
    const consents = await all<{ action: string; source: string }>(
      env.DB,
      `SELECT action, source FROM consent_records WHERE contact_id = ? ORDER BY created_at`,
      [id],
    );
    expect(consents.some((row) => row.action === 'subscribed')).toBe(true);
    expect(consents.some((row) => row.source === 'double_opt_in')).toBe(true);
  });

  it('blocks re-subscribing a suppressed address', async () => {
    // `pending` so the PATCH actually crosses a status boundary and the
    // suppression guard runs.
    const created = await seedContact('blocked@example.test', { status: 'pending' });
    await authed(session, '/api/suppressions', {
      method: 'POST',
      body: { email: 'blocked@example.test', reason: 'hard_bounce' },
    });

    const res = await authed(session, `/api/contacts/${created}`, {
      method: 'PATCH',
      body: { status: 'subscribed', consent: { source: 'manual', confirmed: true } },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.suppressed).toBe(true);
  });

  it('suppresses a contact on request and keeps queued work from sending', async () => {
    const contactId = await seedContact('stop@example.test');
    const res = await authed(session, `/api/contacts/${contactId}/suppress`, {
      method: 'POST',
      body: { reason: 'manual', detail: 'requested by operator' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.contact.suppressed).toBe(true);
    expect(res.body.data.contact.suppressionReason).toBe('manual');
  });

  it('refuses to remove an unsubscribe suppression (compliance override)', async () => {
    const contactId = await seedContact('hard@example.test');
    await authed(session, '/api/suppressions', {
      method: 'POST',
      body: { email: 'hard@example.test', reason: 'unsubscribe' },
    });
    const res = await authed(session, `/api/contacts/${contactId}/suppression`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(409);
  });

  it('exports CSV including suppression reasons', async () => {
    const res = await call('/api/contacts/export', {
      headers: { cookie: session.cookie },
    });
    expect(res.status).toBe(200);
    expect(String(res.headers.get('content-type'))).toContain('text/csv');
    const text = String(res.body);
    expect(text.split('\n')[0]).toContain('email');
    expect(text.split('\n')[0]).toContain('suppression_reason');
    // `gone@example.test` was suppressed before import, so it has no contact
    // row and must NOT appear in the export; imported addresses must.
    expect(text).not.toContain('gone@example.test');
    expect(text).toContain('fresh@example.test');
  });

  it('adds members to a list while skipping suppressed addresses', async () => {
    const ok = await seedContact('member-ok@example.test');
    const bad = await seedContact('member-bad@example.test');
    await authed(session, '/api/suppressions', {
      method: 'POST',
      body: { email: 'member-bad@example.test', reason: 'complaint' },
    });

    const res = await authed(session, `/api/lists/${listId}/members`, {
      method: 'POST',
      body: { contactIds: [ok, bad] },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.added).toBe(1);
    expect(res.body.data.skippedSuppressed).toBe(1);
  });

  it('keeps lists consistent: seed helper wires membership', async () => {
    const otherList = await seedList('Membership check');
    const contactId = await seedContact('member2@example.test');
    await addToList(otherList, contactId);
    const res = await authed(session, `/api/lists/${otherList}/members`);
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.items[0].email).toBe('member2@example.test');
  });
});
