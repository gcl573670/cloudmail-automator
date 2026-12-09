import { beforeAll, describe, expect, it } from 'vitest';
import { nowIso } from '../../src/lib/ids';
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

const CRON_SECRET = 'test-cron-secret-value';
const bearer = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
});

let session: AuthSession;

describe('cron endpoints: authentication, idempotency and jobs', () => {
  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await configureSendable(500);
  });

  it('rejects requests without a bearer token', async () => {
    const res = await call('/api/cron/dispatch', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('rejects a wrong bearer token', async () => {
    const res = await call('/api/cron/dispatch', {
      method: 'POST',
      headers: bearer('not-the-secret'),
    });
    expect(res.status).toBe(401);
  });

  it('rejects a non-bearer authorization header', async () => {
    const res = await call('/api/cron/dispatch', {
      method: 'POST',
      headers: { authorization: CRON_SECRET, 'content-type': 'application/json' },
    });
    expect(res.status).toBe(401);
  });

  it('promotes due scheduled campaigns to queued', async () => {
    // Build a campaign and backdate its schedule so it is due now.
    const templateId = await seedTemplate('Cron dispatch tpl');
    const listId = await seedList('Cron dispatch list');
    const contactId = await seedContact('cron-dispatch@example.test');
    await addToList(listId, contactId);

    const created = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'Cron dispatch',
        subject: 'Due now',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'news@acme.example',
      },
    });
    const id = created.body.data.campaign.id;
    await env.DB.prepare(`UPDATE campaigns SET status = 'scheduled', scheduled_at = ? WHERE id = ?`)
      .bind(new Date(Date.now() - 60_000).toISOString(), id)
      .run();

    const res = await call('/api/cron/dispatch', {
      method: 'POST',
      headers: bearer(CRON_SECRET),
    });
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.ok).toBe(true);
    expect(body.data.duplicate).toBeUndefined();
    expect(body.data.activatedCampaigns).toBeGreaterThanOrEqual(1);
    expect(body.data.enqueuedRecipients).toBe(1);
    expect(typeof body.data.runKey).toBe('string');
    expect(typeof body.data.durationMs).toBe('number');

    // The queue was materialised with the eligible recipient pending.
    const row = await env.DB.prepare(`SELECT status FROM campaign_recipients WHERE campaign_id = ?`)
      .bind(id)
      .first<{ status: string }>();
    expect(row?.status).toBe('pending');
  });

  it('answers duplicate invocations of the same bucket with 200 duplicate:true', async () => {
    // Two calls back-to-back: the second is always in the same one-minute
    // idempotency bucket unless a minute boundary falls between them.
    await call('/api/cron/dispatch', { method: 'POST', headers: bearer(CRON_SECRET) });
    const res = await call('/api/cron/dispatch', {
      method: 'POST',
      headers: bearer(CRON_SECRET),
    });
    expect(res.status).toBe(200); // not an error: retries are expected traffic
    expect(res.body.data.duplicate).toBe(true);

    // The duplicate is counted on the original execution row — the row's
    // `succeeded` status must survive the re-fire.
    const exec = await env.DB.prepare(
      `SELECT status, duplicate_count FROM cron_executions WHERE endpoint = 'dispatch'
        ORDER BY duplicate_count DESC`,
    ).first<{ status: string; duplicate_count: number }>();
    expect(exec).not.toBeNull();
    expect(exec!.duplicate_count).toBeGreaterThanOrEqual(1);
    expect(exec!.status).toBe('succeeded');
  });

  it('processes with the emergency stop active without claiming work', async () => {
    const { updateSettings } = await import('../../src/database/settings');
    await updateSettings(env.DB, { emergencyStop: true }, null);
    try {
      const res = await call('/api/cron/process', {
        method: 'POST',
        headers: bearer(CRON_SECRET),
      });
      expect(res.status).toBe(200);
      const body = res.body;
      expect(body.data.claimed).toBe(0);
      expect(body.data.stoppedReason).toBe('emergency_stop');
    } finally {
      await updateSettings(env.DB, { emergencyStop: false }, null);
    }
  });

  it('reconciles without provider network calls when health is fresh', async () => {
    // Keep health fresh so the job skips provider API calls entirely.
    await env.DB.prepare(`UPDATE providers SET last_health_at = ? WHERE enabled = 1`)
      .bind(nowIso())
      .run();

    const res = await call('/api/cron/reconcile', {
      method: 'POST',
      headers: bearer(CRON_SECRET),
    });
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.data).toHaveProperty('webhooksProcessed');
    expect(body.data).toHaveProperty('campaignsUpdated');
    expect(body.data.providersChecked).toBe(0);
  });

  it('runs cleanup and reports what it removed', async () => {
    const res = await call('/api/cron/cleanup', {
      method: 'POST',
      headers: bearer(CRON_SECRET),
    });
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.data).toHaveProperty('sessions');
    expect(body.data).toHaveProperty('cronExecutions');
    expect(body.data).toHaveProperty('deliveryLogs');
    expect(typeof body.data.runKey).toBe('string');
  });

  it('records every run in cron_executions', async () => {
    const rows = await env.DB.prepare(
      `SELECT endpoint, status, duplicate_count FROM cron_executions ORDER BY started_at`,
    ).all<{ endpoint: string; status: string; duplicate_count: number }>();
    const statuses = rows.results.map((r) => `${r.endpoint}:${r.status}`);
    expect(statuses.some((s) => s.startsWith('dispatch:succeeded'))).toBe(true);
    expect(statuses.some((s) => s.startsWith('process:succeeded'))).toBe(true);
    expect(statuses.some((s) => s.startsWith('reconcile:succeeded'))).toBe(true);
    expect(statuses.some((s) => s.startsWith('cleanup:succeeded'))).toBe(true);

    // Duplicate ticks are counted rather than recorded as separate rows.
    const dup = rows.results.filter((r) => r.endpoint === 'dispatch');
    expect(dup.some((r) => r.duplicate_count >= 1)).toBe(true);
  });
});
