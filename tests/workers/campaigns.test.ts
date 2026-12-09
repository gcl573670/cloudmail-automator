import { beforeAll, describe, expect, it } from 'vitest';
import { all, first } from '../../src/database/db';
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
  setEmergencyStop,
  type AuthSession,
} from './helpers';

describe('campaigns: creation, scheduling and activation', () => {
  let session: AuthSession;
  let templateId: string;
  let listId: string;
  let eligible: string;
  let suppressed: string;
  let pending: string;

  const createCampaign = (extra: Record<string, unknown> = {}) =>
    authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'December promo',
        subject: 'Hi {{first_name}}',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'news@acme.example',
        ...extra,
      },
    });

  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await configureSendable(500);

    templateId = await seedTemplate('Campaign template');
    listId = await seedList('Campaign audience');
    eligible = await seedContact('eligible@example.test', { firstName: 'Ada' });
    pending = await seedContact('pending@example.test', { status: 'pending' });
    suppressed = await seedContact('suppressed@example.test');
    await addToList(listId, eligible);
    await addToList(listId, pending);
    await addToList(listId, suppressed);

    await authed(session, '/api/suppressions', {
      method: 'POST',
      body: { email: 'suppressed@example.test', reason: 'unsubscribe' },
    });
  });

  it('creates a draft campaign and reports eligibility', async () => {
    const res = await createCampaign();
    expect(res.status).toBe(201);
    const campaign = res.body.data.campaign;
    expect(campaign.status).toBe('draft');
    expect(campaign.progress.total).toBe(0);

    const detail = await authed(session, `/api/campaigns/${campaign.id}`);
    expect(detail.status).toBe(200);
    const eligibility = detail.body.data.eligibility;
    expect(eligibility.totalContacts).toBe(3);
    expect(eligibility.eligible).toBe(1);
    expect(eligibility.suppressed).toBe(1);
    expect(eligibility.pending).toBe(1);
  });

  it('is idempotent for campaign creation with the same key', async () => {
    const key = 'test-idempotency-key-0001';
    const first = await createCampaign({ name: 'Idem', idempotencyKey: key });
    const second = await createCampaign({ name: 'Idem', idempotencyKey: key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data.campaign.id).toBe(first.body.data.campaign.id);
  });

  it('validates required fields', async () => {
    const noList = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'x',
        subject: 'y',
        templateId,
        listIds: [],
        senderName: 'Acme',
        senderEmail: 'a@b.co',
      },
    });
    expect(noList.status).toBe(422);
  });

  it('rejects scheduling in the past but accepts a future time', async () => {
    const campaign = (await createCampaign({ name: 'Schedulable' })).body.data.campaign;

    const past = await authed(session, `/api/campaigns/${campaign.id}/schedule`, {
      method: 'POST',
      body: { scheduledAt: new Date(Date.now() - 3600_000).toISOString() },
    });
    expect(past.status).toBe(422);

    const future = await authed(session, `/api/campaigns/${campaign.id}/schedule`, {
      method: 'POST',
      body: { scheduledAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    expect(future.status).toBe(200);
    expect(future.body.data.campaign.status).toBe('scheduled');
  });

  it('blocks activation while the emergency stop is on', async () => {
    const campaign = (await createCampaign({ name: 'Stopped' })).body.data.campaign;
    await setEmergencyStop(true);

    const res = await authed(session, `/api/campaigns/${campaign.id}/activate`, {
      method: 'POST',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.emergencyStop).toBe(true);

    await setEmergencyStop(false);

    const after = await authed(session, `/api/campaigns/${campaign.id}/activate`, {
      method: 'POST',
    });
    expect(after.status).toBe(200);
  });

  it('activates, skips suppressed and pending recipients, and is idempotent', async () => {
    const campaign = (await createCampaign({ name: 'Activation' })).body.data.campaign;

    const res = await authed(session, `/api/campaigns/${campaign.id}/activate`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.campaign.status).toBe('queued');
    expect(res.body.data.activation.enqueued).toBe(1);
    expect(res.body.data.activation.skippedSuppressed).toBe(1);
    expect(res.body.data.activation.skippedPending).toBe(1);

    const rows = await all<{ email: string; status: string; skip_reason: string | null }>(
      env.DB,
      `SELECT email, status, skip_reason FROM campaign_recipients WHERE campaign_id = ?`,
      [campaign.id],
    );
    expect(rows).toHaveLength(3);
    const byEmail = new Map(rows.map((r) => [r.email, r]));
    expect(byEmail.get('eligible@example.test')?.status).toBe('pending');
    expect(byEmail.get('suppressed@example.test')?.status).toBe('skipped');
    expect(byEmail.get('suppressed@example.test')?.skip_reason).toContain('suppressed');
    expect(byEmail.get('pending@example.test')?.status).toBe('skipped');

    // Duplicate activation is refused (idempotency guard).
    const again = await authed(session, `/api/campaigns/${campaign.id}/activate`, {
      method: 'POST',
    });
    expect(again.status).toBe(409);
  });

  it('enforces pause, resume and cancel transitions', async () => {
    const campaign = (await createCampaign({ name: 'Transitions' })).body.data.campaign;
    await authed(session, `/api/campaigns/${campaign.id}/activate`, { method: 'POST' });

    const paused = await authed(session, `/api/campaigns/${campaign.id}/pause`, {
      method: 'POST',
    });
    expect(paused.status).toBe(200);
    expect(paused.body.data.campaign.status).toBe('paused');

    // Cancelling from paused must skip anything still queued.
    const cancelled = await authed(session, `/api/campaigns/${campaign.id}/cancel`, {
      method: 'POST',
      body: { reason: 'audience changed' },
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.campaign.status).toBe('cancelled');
    expect(cancelled.body.data.campaign.cancelReason).toBe('audience changed');

    const skipped = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM campaign_recipients
        WHERE campaign_id = ? AND status = 'skipped' AND skip_reason = 'campaign_cancelled'`,
      [campaign.id],
    );
    expect(skipped?.n).toBe(1);

    // Cancelled campaigns can be deleted; queued ones could not.
    const del = await authed(session, `/api/campaigns/${campaign.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
  });

  it('lists per-recipient results with status filters', async () => {
    const campaign = (await createCampaign({ name: 'Recipients view' })).body.data.campaign;
    await authed(session, `/api/campaigns/${campaign.id}/activate`, { method: 'POST' });

    const allRes = await authed(session, `/api/campaigns/${campaign.id}/recipients`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.data.total).toBe(3);

    const skipped = await authed(
      session,
      `/api/campaigns/${campaign.id}/recipients?status=skipped`,
    );
    expect(skipped.body.data.total).toBe(2);

    const sent = await authed(session, `/api/campaigns/${campaign.id}/recipients?status=sent`);
    expect(sent.body.data.total).toBe(0);
  });

  it('renders a campaign preview with rendered variables', async () => {
    const campaign = (await createCampaign({ name: 'Preview target' })).body.data.campaign;
    const res = await authed(session, `/api/campaigns/${campaign.id}/preview`, {
      method: 'POST',
      body: {},
    });
    expect(res.status).toBe(200);
    expect(res.body.data.html).toContain('Hi Ada');
    expect(res.body.data.html).toContain('/u/');
    expect(res.body.data.subject).toBe('Hi {{first_name}}'.replace('{{first_name}}', 'Ada'));
  });
});
