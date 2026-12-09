import { beforeAll, describe, expect, it } from 'vitest';
import { processQueue } from '../../src/campaigns/engine';
import { selectProvider } from '../../src/email/dispatcher';
import { recordProviderSend } from '../../src/email/providerRepo';
import { first, run } from '../../src/database/db';
import type { Env } from '../../src/env';
import {
  addToList,
  applyMigrations,
  authed,
  bootstrapAdmin,
  configureSendable,
  env,
  seedContact,
  seedList,
  seedTemplate,
  type AuthSession,
} from './helpers';

/** Mocked provider transports — no network is ever touched. */
const okFetch = (async () =>
  new Response(JSON.stringify({ messageId: 'msg-mocked-1' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch;

const rateLimitedFetch = (async () =>
  new Response(JSON.stringify({ message: 'slow down' }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '30' },
  })) as unknown as typeof fetch;

const rejectedFetch = (async () =>
  new Response(JSON.stringify({ message: 'invalid recipient' }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch;

async function launchCampaign(name: string): Promise<string> {
  const templateId = await seedTemplate(`${name} tpl`);
  const listId = await seedList(`${name} list`);
  const contactId = await seedContact(`${name.toLowerCase().replace(/\s+/g, '-')}@example.test`);
  await addToList(listId, contactId);

  const created = await authed(session, '/api/campaigns', {
    method: 'POST',
    body: {
      name,
      subject: `Hi from ${name}`,
      templateId,
      listIds: [listId],
      senderName: 'Acme',
      senderEmail: 'news@acme.example',
    },
  });
  const id = created.body.data.campaign.id;
  const activated = await authed(session, `/api/campaigns/${id}/activate`, { method: 'POST' });
  expect(activated.status).toBe(200);
  return id;
}

/** Makes deferred rows claimable again (backoff would otherwise wait). */
async function forceDue(campaignId: string): Promise<void> {
  await run(
    env.DB,
    `UPDATE campaign_recipients SET next_attempt_at = ?
      WHERE campaign_id = ? AND status = 'pending'`,
    [new Date(Date.now() - 1000).toISOString(), campaignId],
  );
}

let session: AuthSession;

describe('delivery engine: mocked providers, retries and quotas', () => {
  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await configureSendable(500);
  });

  it('delivers a queued recipient through the mocked provider exactly once', async () => {
    const campaignId = await launchCampaign('Happy path');

    const firstRun = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
    expect(firstRun.claimed).toBe(1);
    expect(firstRun.sent).toBe(1);
    expect(firstRun.failed).toBe(0);

    const recipient = await first<{ status: string; provider_message_id: string | null }>(
      env.DB,
      `SELECT status, provider_message_id FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(recipient?.status).toBe('sent');
    expect(recipient?.provider_message_id).toBe('msg-mocked-1');

    // Usage + delivery log recorded (never estimates).
    const usage = await first<{ sent_count: number }>(
      env.DB,
      `SELECT sent_count FROM provider_usage WHERE provider_id = 'provider_brevo'`,
    );
    expect(usage?.sent_count).toBeGreaterThanOrEqual(1);

    const log = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM delivery_logs WHERE campaign_id = ? AND event = 'accepted'`,
      [campaignId],
    );
    expect(log?.n).toBe(1);

    // A second run must not resend: the row is no longer claimable.
    const secondRun = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
    expect(secondRun.claimed).toBe(0);
    expect(secondRun.sent).toBe(0);
  });

  it('defers temporary failures with backoff and fails after max attempts', async () => {
    const campaignId = await launchCampaign('Retry path');

    // Attempt 1: temporary 429 -> deferred, row returns to pending.
    const run1 = await processQueue(env as unknown as Env, { fetchImpl: rateLimitedFetch });
    expect(run1.deferred).toBe(1);

    let row = await first<{ status: string; attempt: number; next_attempt_at: string }>(
      env.DB,
      `SELECT status, attempt, next_attempt_at FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(row?.status).toBe('pending');
    expect(row?.attempt).toBe(1);
    expect(Date.parse(row!.next_attempt_at)).toBeGreaterThan(Date.now());

    // Attempts 2 and 3: still temporary.
    await forceDue(campaignId);
    const run2 = await processQueue(env as unknown as Env, { fetchImpl: rateLimitedFetch });
    expect(run2.deferred).toBe(1);

    await forceDue(campaignId);
    const run3 = await processQueue(env as unknown as Env, { fetchImpl: rateLimitedFetch });
    expect(run3.deferred).toBe(1);

    // Attempt 4: retries exhausted -> permanent failure, never retried again.
    await forceDue(campaignId);
    const run4 = await processQueue(env as unknown as Env, { fetchImpl: rateLimitedFetch });
    expect(run4.failed).toBe(1);

    row = await first<{ status: string; attempt: number; next_attempt_at: string }>(
      env.DB,
      `SELECT status, attempt, next_attempt_at FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(row?.status).toBe('failed');

    // No further claim is possible.
    await forceDue(campaignId);
    const run5 = await processQueue(env as unknown as Env, { fetchImpl: rateLimitedFetch });
    expect(run5.claimed).toBe(0);
  });

  it('never retries a permanent provider rejection', async () => {
    const campaignId = await launchCampaign('Permanent failure');

    const result = await processQueue(env as unknown as Env, { fetchImpl: rejectedFetch });
    expect(result.failed).toBe(1);

    const row = await first<{ status: string; attempt: number }>(
      env.DB,
      `SELECT status, attempt FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(row?.status).toBe('failed');
    expect(row?.attempt).toBe(1);

    // Even if the row were somehow made claimable again, run shows 0 claimed.
    await forceDue(campaignId);
    const rerun = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
    expect(rerun.claimed).toBe(0);
  });

  it('skips a suppressed recipient at send time (defense in depth)', async () => {
    const campaignId = await launchCampaign('Late suppression');

    // Suppress the recipient AFTER activation — send-time check must catch it.
    const contact = await first<{ id: string; email: string }>(
      env.DB,
      `SELECT c.id, c.email FROM contacts c
         JOIN list_members lm ON lm.contact_id = c.id
         JOIN campaign_recipients cr ON cr.contact_id = c.id
        WHERE cr.campaign_id = ?`,
      [campaignId],
    );
    await run(
      env.DB,
      `INSERT INTO suppressions (id, email, reason, contact_id, source, detail, created_at)
       VALUES (?, ?, 'unsubscribe', ?, 'test', 'late suppression', ?)`,
      [`sup-${Date.now()}`, contact!.email.toLowerCase(), contact!.id, new Date().toISOString()],
    );

    const result = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
    expect(result.skipped).toBe(1);
    expect(result.sent).toBe(0);

    const row = await first<{ status: string; skip_reason: string }>(
      env.DB,
      `SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = ?`,
      [campaignId],
    );
    expect(row?.status).toBe('skipped');
    expect(row?.skip_reason).toContain('suppressed');
  });

  it('stops processing when the daily quota is reached', async () => {
    const campaignId = await launchCampaign('Quota stop');
    const { updateSettings } = await import('../../src/database/settings');
    const original = await import('../../src/database/settings').then((m) => m.getSettings(env.DB));

    // Target 0 means "already at quota" for the gate.
    await updateSettings(env.DB, { targetDailyLimit: 0 }, null);
    try {
      const result = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
      expect(result.stoppedReason).toBe('daily_limit_reached');
      expect(result.claimed).toBe(0);

      const row = await first<{ status: string }>(
        env.DB,
        `SELECT status FROM campaign_recipients WHERE campaign_id = ?`,
        [campaignId],
      );
      expect(row?.status).toBe('pending'); // untouched, resumes after reset
    } finally {
      await updateSettings(env.DB, { targetDailyLimit: original.targetDailyLimit }, null);
    }
  });

  it('stops processing while the emergency stop is active', async () => {
    const campaignId = await launchCampaign('Emergency stop');
    await setEmergency(true);
    try {
      const result = await processQueue(env as unknown as Env, { fetchImpl: okFetch });
      expect(result.stoppedReason).toBe('emergency_stop');
      expect(result.claimed).toBe(0);
    } finally {
      await setEmergency(false);
    }
    expect(campaignId).toBeTruthy();
  });

  it('skips a provider whose configured daily capacity is exhausted', async () => {
    const before = await selectProvider(env as unknown as Env);
    expect(before).not.toBeNull();

    // Exhaust today's configured limit for the only enabled provider.
    const usage = await first<{ id: string }>(
      env.DB,
      `SELECT id FROM provider_usage WHERE provider_id = 'provider_brevo'`,
    );
    const already = usage ? await sentToday() : 0;
    await recordProviderSend(env.DB, 'provider_brevo', 500 - already + 10);

    const after = await selectProvider(env as unknown as Env);
    expect(after).toBeNull();

    // Clean up so later assertions in this file see usable capacity.
    await run(env.DB, `DELETE FROM provider_usage WHERE provider_id = 'provider_brevo'`);
    await recordProviderSend(env.DB, 'provider_brevo', 1);
  });
});

async function sentToday(): Promise<number> {
  const row = await first<{ n: number }>(
    env.DB,
    `SELECT COALESCE(SUM(sent_count), 0) AS n FROM provider_usage WHERE provider_id = 'provider_brevo'`,
  );
  return row?.n ?? 0;
}

async function setEmergency(enabled: boolean): Promise<void> {
  const { updateSettings } = await import('../../src/database/settings');
  await updateSettings(env.DB, { emergencyStop: enabled }, null);
}
