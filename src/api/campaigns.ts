import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import type { Env } from '../env';
import { all, count, first, run, type SqlParam } from '../database/db';
import { conflict, notFound, providerError, validationFailed } from '../lib/errors';
import { audit } from '../security/audit';
import { nowIso } from '../lib/ids';
import {
  createCampaign,
  deleteCampaign,
  getCampaignRow,
  getCampaignView,
  listCampaigns,
  setCampaignStatus,
  updateCampaign,
  type CampaignStatus,
} from '../campaigns/repository';
import { activateCampaign, estimateRecipients } from '../campaigns/engine';
import { getTemplateRow } from '../templates/repository';
import { ensureUnsubscribeFooter, htmlToText, renderEmail } from '../templates/renderer';
import { createUnsubscribeToken } from '../compliance/unsubscribe';
import { dispatchMessage } from '../email/dispatcher';
import { clientIp, getAuth, ok, paginationFrom, query, readJsonBody, requireAuth } from './helpers';

/**
 * Campaigns (`/api/campaigns`).
 *
 * Lifecycle: draft -> (scheduled) -> queued -> processing -> completed.
 * `activateCampaign` performs every safety validation (template validity,
 * suppression filtering, emergency stop) and materialises the durable queue.
 */
export const campaignRoutes = new Hono<AppEnv>();

campaignRoutes.use('*', requireAuth());

const STATUSES = [
  'draft',
  'scheduled',
  'queued',
  'processing',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;

const EDITABLE: CampaignStatus[] = ['draft', 'scheduled'];

// ---------------------------------------------------------------------------
// List & create
// ---------------------------------------------------------------------------

campaignRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c);
  const status = query(c, 'status');
  if (status && !STATUSES.includes(status as CampaignStatus)) {
    throw validationFailed('Unknown campaign status filter.', { field: 'status' });
  }

  const result = await listCampaigns(c.env.DB, {
    status: status as CampaignStatus | undefined,
    search: query(c, 'search'),
    page,
    pageSize,
  });
  return ok(c, result);
});

const createSchema = z.object({
  name: z.string().trim().min(1, 'Campaign name is required.').max(200),
  subject: z.string().trim().min(1, 'Subject line is required.').max(300),
  templateId: z.string().min(1, 'Select an email template.'),
  listIds: z.array(z.string()).min(1, 'Select at least one email list.').max(50),
  senderName: z.string().trim().min(1, 'Sender name is required.').max(200),
  senderEmail: z.string().trim().min(1, 'Sender email is required.').max(320),
  replyTo: z.string().trim().max(320).nullish(),
  /**
   * What the campaign is for. Defaults to the conservative value: `marketing`
   * campaigns are never routed through Microsoft 365 (whose acceptable-use
   * policy covers correspondence and business notifications only).
   */
  purpose: z.enum(['transactional', 'marketing']).default('marketing'),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

campaignRoutes.post('/', async (c) => {
  const body = await readJsonBody(c, createSchema.parse);

  const campaign = await createCampaign(c.env.DB, {
    name: body.name,
    subject: body.subject,
    templateId: body.templateId,
    listIds: body.listIds,
    senderName: body.senderName,
    senderEmail: body.senderEmail,
    replyTo: body.replyTo ?? null,
    purpose: body.purpose,
    idempotencyKey: body.idempotencyKey ?? null,
    createdBy: getAuth(c).user.id,
  });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.created',
    targetType: 'campaign',
    targetId: campaign.id,
    metadata: { name: campaign.name, listIds: campaign.listIds, purpose: campaign.purpose },
    ipAddress: clientIp(c),
  });

  return ok(c, { campaign }, 201);
});

// ---------------------------------------------------------------------------
// Single campaign
// ---------------------------------------------------------------------------

campaignRoutes.get('/:id', async (c) => {
  const campaign = await getCampaignView(c.env.DB, c.req.param('id'));
  if (!campaign) {
    throw notFound('Campaign not found.');
  }

  const row = await getCampaignRow(c.env.DB, campaign.id);
  const eligibility = row ? await estimateRecipients(c.env, row) : null;

  return ok(c, { campaign, eligibility });
});

const patchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  subject: z.string().trim().min(1).max(300).optional(),
  templateId: z.string().min(1).optional(),
  listIds: z.array(z.string()).min(1).max(50).optional(),
  senderName: z.string().trim().min(1).max(200).optional(),
  senderEmail: z.string().trim().min(1).max(320).optional(),
  replyTo: z.string().trim().max(320).nullish(),
  purpose: z.enum(['transactional', 'marketing']).optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullish(),
});

campaignRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, patchSchema.parse);

  const campaign = await updateCampaign(c.env.DB, id, {
    name: body.name,
    subject: body.subject,
    templateId: body.templateId,
    listIds: body.listIds,
    senderName: body.senderName,
    senderEmail: body.senderEmail,
    replyTo: body.replyTo === undefined ? undefined : body.replyTo,
    purpose: body.purpose,
    scheduledAt: body.scheduledAt === undefined ? undefined : body.scheduledAt,
  });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.updated',
    targetType: 'campaign',
    targetId: id,
    metadata: { changed: Object.keys(body) },
    ipAddress: clientIp(c),
  });

  return ok(c, { campaign });
});

campaignRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  // Enforces draft/cancelled/failed-only and 404s unknown ids.
  await deleteCampaign(c.env.DB, id);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.deleted',
    targetType: 'campaign',
    targetId: id,
    ipAddress: clientIp(c),
  });

  return ok(c, { deleted: true });
});

// ---------------------------------------------------------------------------
// Preview & test send
// ---------------------------------------------------------------------------

async function buildPreview(
  env: Env,
  campaignId: string,
  sampleEmail?: string,
): Promise<{ subject: string; html: string; text: string; missingVariables: string[] }> {
  const campaign = await getCampaignRow(env.DB, campaignId);
  if (!campaign) {
    throw notFound('Campaign not found.');
  }
  const template = await getTemplateRow(env.DB, campaign.template_id);
  if (!template) {
    throw validationFailed('The campaign template no longer exists.', {
      field: 'templateId',
    });
  }

  const listIds = JSON.parse(campaign.list_ids) as string[];
  const listName = listIds.length
    ? ((
        await first<{ name: string }>(env.DB, `SELECT name FROM email_lists WHERE id = ?`, [
          listIds[0]!,
        ])
      )?.name ?? '')
    : '';

  let sample: Record<string, unknown> = {
    first_name: 'Ada',
    last_name: 'Lovelace',
    email: sampleEmail ?? 'ada@example.com',
    company: 'Example Ltd',
    list_name: listName,
    campaign_name: campaign.name,
    unsubscribe_url: `${env.APP_URL.replace(/\/$/, '')}/u/preview-token`,
  };

  if (sampleEmail) {
    const contact = await first<{
      email: string;
      first_name: string | null;
      last_name: string | null;
      company: string | null;
      custom_fields: string;
    }>(
      env.DB,
      `SELECT email, first_name, last_name, company, custom_fields
         FROM contacts WHERE normalized_email = lower(?)`,
      [sampleEmail],
    );
    if (contact) {
      const contactId = (
        await first<{ id: string }>(env.DB, `SELECT id FROM contacts WHERE email = ?`, [
          contact.email,
        ])
      )?.id;
      const token = contactId ? await createUnsubscribeToken(env, contactId) : 'preview-token';
      let custom: Record<string, unknown> = {};
      try {
        custom = JSON.parse(contact.custom_fields) as Record<string, unknown>;
      } catch {
        custom = {};
      }
      sample = {
        ...sample,
        email: contact.email,
        first_name: contact.first_name ?? '',
        last_name: contact.last_name ?? '',
        company: contact.company ?? '',
        unsubscribe_url: `${env.APP_URL.replace(/\/$/, '')}/u/${token}`,
        ...custom,
      };
    }
  }

  const rendered = renderEmail(
    { subject: campaign.subject, html: template.html, text: template.text },
    sample,
  );
  const html = ensureUnsubscribeFooter(rendered.html, sample.unsubscribe_url as string, true);

  return {
    subject: rendered.subject,
    html,
    text: rendered.text || htmlToText(rendered.html),
    missingVariables: rendered.missing,
  };
}

const previewSchema = z.object({
  sampleEmail: z.string().max(320).optional(),
});

campaignRoutes.post('/:id/preview', async (c) => {
  const body = await readJsonBody(c, previewSchema.parse, { required: false });
  const preview = await buildPreview(c.env, c.req.param('id'), body.sampleEmail);
  return ok(c, preview);
});

const testSchema = z.object({
  to: z.string().trim().min(1, 'A recipient address is required.').max(320),
});

campaignRoutes.post('/:id/test', async (c) => {
  const body = await readJsonBody(c, testSchema.parse);
  const preview = await buildPreview(c.env, c.req.param('id'), body.to);
  const campaign = await getCampaignRow(c.env.DB, c.req.param('id'));
  if (!campaign) {
    throw notFound('Campaign not found.');
  }

  // A test send is a single ad-hoc message: it does not consume campaign or
  // quota bookkeeping (`recordUsage: false`).
  const result = await dispatchMessage(
    c.env,
    {
      to: body.to,
      from: { email: campaign.sender_email, name: campaign.sender_name },
      replyTo: campaign.reply_to ?? undefined,
      subject: `[TEST] ${preview.subject}`,
      html: preview.html,
      text: preview.text,
      correlationId: `test:${campaign.id}`,
    },
    {
      recordUsage: false,
      requestId: c.get('requestId'),
      // A test send carries the campaign's purpose so it can never reach a
      // provider the campaign itself is not allowed to use.
      purpose: campaign.purpose === 'transactional' ? 'transactional' : 'marketing',
    },
  );

  if (!result.ok) {
    throw providerError(result.error?.message ?? 'The test send failed.', {
      provider: result.providerSlug,
      code: result.error?.code,
    });
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.test_sent',
    targetType: 'campaign',
    targetId: campaign.id,
    metadata: { to: body.to, provider: result.providerSlug },
    ipAddress: clientIp(c),
  });

  return ok(c, {
    sent: true,
    provider: result.providerSlug,
    messageId: result.messageId ?? null,
  });
});

// ---------------------------------------------------------------------------
// Scheduling & lifecycle
// ---------------------------------------------------------------------------

const scheduleSchema = z.object({
  scheduledAt: z.string().datetime({ offset: true, message: 'Use an ISO-8601 timestamp.' }),
});

campaignRoutes.post('/:id/schedule', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, scheduleSchema.parse);

  const row = await getCampaignRow(c.env.DB, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (!EDITABLE.includes(row.status)) {
    throw conflict(`A campaign in "${row.status}" status can no longer be scheduled.`, {
      status: row.status,
    });
  }
  if (Date.parse(body.scheduledAt) <= Date.now()) {
    throw validationFailed('The scheduled time must be in the future.', {
      field: 'scheduledAt',
    });
  }

  await setCampaignStatus(c.env.DB, id, 'scheduled', { scheduledAt: body.scheduledAt });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.scheduled',
    targetType: 'campaign',
    targetId: id,
    metadata: { scheduledAt: body.scheduledAt },
    ipAddress: clientIp(c),
  });

  const campaign = await getCampaignView(c.env.DB, id);
  return ok(c, { campaign });
});

campaignRoutes.post('/:id/activate', async (c) => {
  const id = c.req.param('id');
  const row = await getCampaignRow(c.env.DB, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (!row.sender_email.trim()) {
    throw validationFailed('Configure the sender identity before activating.', {
      field: 'senderEmail',
    });
  }

  // Validates template, lists, suppressions and the emergency stop, then
  // materialises the queue. Duplicate activation -> 409 (idempotency guard).
  const result = await activateCampaign(c.env, id, { userId: getAuth(c).user.id });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.activated',
    targetType: 'campaign',
    targetId: id,
    metadata: { ...result },
    ipAddress: clientIp(c),
  });

  const campaign = await getCampaignView(c.env.DB, id);
  return ok(c, { campaign, activation: result });
});

campaignRoutes.post('/:id/pause', async (c) => {
  const id = c.req.param('id');
  const row = await getCampaignRow(c.env.DB, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (!['queued', 'processing'].includes(row.status)) {
    throw conflict(`A campaign in "${row.status}" status cannot be paused.`, {
      status: row.status,
    });
  }

  await setCampaignStatus(c.env.DB, id, 'paused', { pausedAt: nowIso() });
  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.paused',
    targetType: 'campaign',
    targetId: id,
    ipAddress: clientIp(c),
  });

  const campaign = await getCampaignView(c.env.DB, id);
  return ok(c, { campaign });
});

campaignRoutes.post('/:id/resume', async (c) => {
  const id = c.req.param('id');
  const row = await getCampaignRow(c.env.DB, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (row.status !== 'paused') {
    throw conflict(`A campaign in "${row.status}" status cannot be resumed.`, {
      status: row.status,
    });
  }

  // Back to `scheduled` when its time has not arrived yet, otherwise `queued`.
  const nextStatus: CampaignStatus =
    row.scheduled_at && Date.parse(row.scheduled_at) > Date.now() ? 'scheduled' : 'queued';
  await setCampaignStatus(c.env.DB, id, nextStatus, { pausedAt: null });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.resumed',
    targetType: 'campaign',
    targetId: id,
    metadata: { status: nextStatus },
    ipAddress: clientIp(c),
  });

  const campaign = await getCampaignView(c.env.DB, id);
  return ok(c, { campaign });
});

const cancelSchema = z.object({
  reason: z.string().trim().min(1, 'A cancellation reason is required.').max(500),
});

campaignRoutes.post('/:id/cancel', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, cancelSchema.parse);

  const row = await getCampaignRow(c.env.DB, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (['completed', 'cancelled'].includes(row.status)) {
    throw conflict(`A campaign in "${row.status}" status cannot be cancelled.`, {
      status: row.status,
    });
  }

  await setCampaignStatus(c.env.DB, id, 'cancelled', {
    cancelReason: body.reason,
    completedAt: nowIso(),
  });
  // Everything still queued stops immediately.
  await run(
    c.env.DB,
    `UPDATE campaign_recipients
        SET status = 'skipped', skip_reason = 'campaign_cancelled', updated_at = ?
      WHERE campaign_id = ? AND status IN ('pending', 'sending')`,
    [nowIso(), id],
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'campaign.cancelled',
    targetType: 'campaign',
    targetId: id,
    metadata: { reason: body.reason },
    ipAddress: clientIp(c),
  });

  const campaign = await getCampaignView(c.env.DB, id);
  return ok(c, { campaign });
});

// ---------------------------------------------------------------------------
// Per-recipient results
// ---------------------------------------------------------------------------

campaignRoutes.get('/:id/recipients', async (c) => {
  const campaignId = c.req.param('id');
  const campaign = await getCampaignRow(c.env.DB, campaignId);
  if (!campaign) {
    throw notFound('Campaign not found.');
  }

  const { page, pageSize } = paginationFrom(c);
  const status = query(c, 'status');
  if (status && !['pending', 'sending', 'sent', 'failed', 'skipped'].includes(status)) {
    throw validationFailed('Unknown recipient status filter.', { field: 'status' });
  }

  const where: string[] = ['campaign_id = ?'];
  const params: SqlParam[] = [campaignId];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const total = await count(
    c.env.DB,
    `SELECT count(*) AS n FROM campaign_recipients ${whereSql}`,
    params,
  );
  const rows = await all<{
    id: string;
    email: string;
    status: string;
    skip_reason: string | null;
    attempt: number;
    max_attempts: number;
    provider_message_id: string | null;
    sent_at: string | null;
    last_error: string | null;
    updated_at: string;
  }>(
    c.env.DB,
    `SELECT id, email, status, skip_reason, attempt, max_attempts,
            provider_message_id, sent_at, last_error, updated_at
       FROM campaign_recipients ${whereSql}
      ORDER BY created_at ASC
      LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  const items = rows.map((row) => ({
    id: row.id,
    email: row.email,
    status: row.status,
    skipReason: row.skip_reason,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    providerMessageId: row.provider_message_id,
    sentAt: row.sent_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  }));

  return ok(c, { items, total, page, pageSize });
});
