import type { Env } from '../env';
import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { conflict, notFound, validationFailed } from '../lib/errors';
import {
  getCampaignRow,
  refreshCampaignCounters,
  setCampaignStatus,
  type CampaignRow,
} from './repository';
import { getTemplateRow } from '../templates/repository';
import { renderEmail, ensureUnsubscribeFooter } from '../templates/renderer';
import { validateTemplate } from '../templates/validate';
import { suppressedEmails } from '../compliance/suppression';
import { buildListUnsubscribeHeader, createUnsubscribeToken } from '../compliance/unsubscribe';
import { checkSendAllowed, type SendBlockReason } from '../email/capacity';
import { dispatchMessage } from '../email/dispatcher';
import { normalizeEmail } from '../lib/email';

/**
 * Campaign execution engine.
 *
 * Durability model: `campaign_recipients` *is* the queue. Every row carries
 * its own status, attempt counter, next-attempt time and lease. A Worker that
 * is terminated mid-batch simply leaves rows in `sending` with an expired
 * lease; the next cron invocation reclaims them. Nothing lives only in memory.
 */

const DEFAULT_MAX_ATTEMPTS = 4;
const LEASE_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;

export interface EligibilitySummary {
  totalContacts: number;
  eligible: number;
  unsubscribed: number;
  suppressed: number;
  pending: number;
}

/**
 * Counts how many recipients a campaign would actually reach.
 * Used for the pre-activation review screen.
 */
export async function estimateRecipients(
  env: Env,
  campaign: CampaignRow,
): Promise<EligibilitySummary> {
  const listIds = JSON.parse(campaign.list_ids) as string[];
  if (listIds.length === 0) {
    return { totalContacts: 0, eligible: 0, unsubscribed: 0, suppressed: 0, pending: 0 };
  }
  const placeholders = listIds.map(() => '?').join(', ');

  const rows = await all<{ email: string; status: string }>(
    env.DB,
    `SELECT DISTINCT c.email, c.status
       FROM contacts c
       JOIN list_members lm ON lm.contact_id = c.id
      WHERE lm.list_id IN (${placeholders})`,
    listIds,
  );

  const suppressions = await suppressedEmails(
    env.DB,
    rows.map((r) => r.email),
  );

  const summary: EligibilitySummary = {
    totalContacts: rows.length,
    eligible: 0,
    unsubscribed: 0,
    suppressed: 0,
    pending: 0,
  };

  for (const row of rows) {
    if (row.status === 'unsubscribed') {
      summary.unsubscribed += 1;
      continue;
    }
    if (row.status !== 'subscribed') {
      summary.pending += 1;
      continue;
    }
    if (suppressions.has(normalizeEmail(row.email))) {
      summary.suppressed += 1;
      continue;
    }
    summary.eligible += 1;
  }

  return summary;
}

export interface ActivationResult {
  campaignId: string;
  enqueued: number;
  skippedSuppressed: number;
  skippedUnsubscribed: number;
  skippedPending: number;
}

/**
 * Validates a campaign and materialises its recipient queue.
 *
 * Re-checking suppression at fan-out time (not just at import time) is what
 * guarantees that an address unsubscribed after the CSV was imported will
 * still never receive the campaign.
 */
export async function activateCampaign(
  env: Env,
  campaignId: string,
  _actor?: { userId?: string | null },
): Promise<ActivationResult> {
  const campaign = await getCampaignRow(env.DB, campaignId);
  if (!campaign) {
    throw notFound('Campaign not found.');
  }
  if (!['draft', 'scheduled', 'paused'].includes(campaign.status)) {
    throw conflict(`A campaign in "${campaign.status}" status cannot be activated.`, {
      status: campaign.status,
    });
  }

  const settings = await checkSendAllowed(env);
  if (!settings.allowed) {
    throw conflict(blockMessage(settings.reason!), {
      reason: settings.reason,
      emergencyStop: settings.report.emergencyStop,
      globalPause: settings.report.globalPause,
    });
  }

  const template = await getTemplateRow(env.DB, campaign.template_id);
  if (!template) {
    throw validationFailed('The campaign template no longer exists.');
  }

  const validation = validateTemplate({
    subject: template.subject,
    html: template.html,
    text: template.text,
  });
  if (!validation.valid) {
    throw conflict('The template must be fixed before this campaign can be activated.', {
      errors: validation.errors,
    });
  }

  const listIds = JSON.parse(campaign.list_ids) as string[];
  const placeholders = listIds.map(() => '?').join(', ');
  const contacts = await all<{ id: string; email: string; status: string }>(
    env.DB,
    `SELECT DISTINCT c.id, c.email, c.status
       FROM contacts c
       JOIN list_members lm ON lm.contact_id = c.id
      WHERE lm.list_id IN (${placeholders})`,
    listIds,
  );

  const suppressions = await suppressedEmails(
    env.DB,
    contacts.map((c) => c.email),
  );

  const now = nowIso();
  const maxAttempts = readMaxAttempts(env);
  let enqueued = 0;
  let skippedSuppressed = 0;
  let skippedUnsubscribed = 0;
  let skippedPending = 0;

  for (const contact of contacts) {
    const normalized = normalizeEmail(contact.email);
    const suppression = suppressions.get(normalized);
    const ineligible = suppression !== undefined || contact.status !== 'subscribed';

    const status = ineligible ? 'skipped' : 'pending';
    const skipReason = suppression
      ? `suppressed:${suppression.reason}`
      : contact.status === 'unsubscribed'
        ? 'unsubscribed'
        : contact.status !== 'subscribed'
          ? `status:${contact.status}`
          : null;

    if (ineligible) {
      if (suppression) skippedSuppressed += 1;
      else if (contact.status === 'unsubscribed') skippedUnsubscribed += 1;
      else skippedPending += 1;
    } else {
      enqueued += 1;
    }

    await run(
      env.DB,
      `INSERT INTO campaign_recipients (
          id, campaign_id, contact_id, email, personalization, status, skip_reason,
          max_attempts, next_attempt_at, idempotency_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (campaign_id, contact_id) DO UPDATE SET
          status = excluded.status,
          skip_reason = excluded.skip_reason,
          updated_at = excluded.updated_at`,
      [
        newId(),
        campaignId,
        contact.id,
        contact.email,
        status,
        skipReason,
        status === 'skipped' ? 0 : maxAttempts,
        now,
        `${campaignId}:${contact.id}`,
        now,
        now,
      ],
    );
  }

  await setCampaignStatus(env.DB, campaignId, 'queued', {
    startedAt: campaign.started_at ?? now,
    totalRecipients: enqueued + skippedSuppressed + skippedUnsubscribed + skippedPending,
  });
  await refreshCampaignCounters(env.DB, campaignId);

  return {
    campaignId,
    enqueued,
    skippedSuppressed,
    skippedUnsubscribed,
    skippedPending,
  };
}

function blockMessage(reason: SendBlockReason): string {
  switch (reason) {
    case 'emergency_stop':
      return 'The emergency stop is active. Disable it before activating campaigns.';
    case 'global_pause':
      return 'Sending is globally paused. Resume it before activating campaigns.';
    case 'daily_limit_reached':
      return 'The daily sending limit has already been reached today.';
    case 'no_provider_capacity':
      return 'No enabled provider has credentials and a configured daily limit.';
    case 'sending_window':
      return 'Outside the configured sending window.';
    default:
      return 'Sending is currently blocked.';
  }
}

function readMaxAttempts(env: Env): number {
  const raw = env.MAX_DELIVERY_ATTEMPTS;
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10) : DEFAULT_MAX_ATTEMPTS;
}

export function readBatchSize(env: Env): number {
  const parsed = Number.parseInt(env.PROCESS_BATCH_SIZE ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 50) : 25;
}

/**
 * Returns rows whose delivery lease expired (Worker died mid-send) to the
 * pending state, or fails them when they have no attempts left.
 */
export async function reclaimExpiredLeases(env: Env): Promise<number> {
  const now = nowIso();
  const maxAttempts = readMaxAttempts(env);

  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'failed',
            last_error = COALESCE(last_error, 'delivery lease expired with no attempts left'),
            lease_token = NULL,
            updated_at = ?
      WHERE status = 'sending'
        AND lease_until IS NOT NULL
        AND lease_until <= ?
        AND attempt >= max_attempts`,
    [now, now],
  );

  const res = await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'pending', lease_until = NULL, lease_token = NULL, updated_at = ?
      WHERE status = 'sending'
        AND lease_until IS NOT NULL
        AND lease_until <= ?
        AND attempt < ?`,
    [now, now, maxAttempts],
  );
  return res.meta?.changes ?? 0;
}

export interface ClaimedRecipient {
  id: string;
  campaign_id: string;
  contact_id: string;
  email: string;
  attempt: number;
  max_attempts: number;
}

/**
 * Atomically claims up to `limit` ready recipients.
 *
 * Three steps instead of `UPDATE ... RETURNING` so behaviour is identical on
 * local Miniflare D1 and remote D1: select candidates, claim them with a
 * `status = 'pending'` guard under a unique lease token, then read back only
 * the rows we actually won.
 */
export async function claimRecipients(env: Env, limit: number): Promise<ClaimedRecipient[]> {
  const now = nowIso();
  const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
  const leaseToken = newId();

  const candidates = await all<{ id: string }>(
    env.DB,
    `SELECT cr.id
       FROM campaign_recipients cr
       JOIN campaigns cp ON cp.id = cr.campaign_id
      WHERE cr.status = 'pending'
        AND cr.next_attempt_at <= ?
        AND (cr.lease_until IS NULL OR cr.lease_until <= ?)
        AND cp.status IN ('queued', 'processing')
      ORDER BY cr.next_attempt_at ASC, cr.created_at ASC
      LIMIT ?`,
    [now, now, limit],
  );

  if (candidates.length === 0) {
    return [];
  }

  const ids = candidates.map((c) => c.id);
  const placeholders = ids.map(() => '?').join(', ');

  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'sending',
            attempt = attempt + 1,
            lease_until = ?,
            lease_token = ?,
            updated_at = ?
      WHERE id IN (${placeholders}) AND status = 'pending'`,
    [leaseUntil, leaseToken, now, ...ids],
  );

  const claimed = await all<ClaimedRecipient>(
    env.DB,
    `SELECT id, campaign_id, contact_id, email, attempt, max_attempts
       FROM campaign_recipients
      WHERE id IN (${placeholders}) AND status = 'sending' AND lease_token = ?
      ORDER BY created_at ASC`,
    [...ids, leaseToken],
  );

  return claimed;
}

export interface ProcessResult {
  claimed: number;
  sent: number;
  failed: number;
  deferred: number;
  skipped: number;
  stoppedReason: SendBlockReason | null;
}

export interface ProcessOptions {
  limit?: number;
  requestId?: string;
  /** Injected transport so tests never touch a real provider. */
  fetchImpl?: typeof fetch;
  /** Overrides the send-allowed check (used by unit tests). */
  skipGate?: boolean;
}

/**
 * Claims a batch of recipients and attempts delivery.
 *
 * Retry semantics:
 *   * permanent failures (invalid address, rejected content, auth error) are
 *     final — they are never retried
 *   * temporary failures are requeued with exponential backoff + jitter until
 *     `max_attempts`
 *   * a message is only marked `sent` after the provider accepted it, so a
 *     crash between send and record can at worst re-send after the lease
 *     expires — the idempotency key and provider message id keep that window
 *     observable in `delivery_logs`
 */
export async function processQueue(env: Env, options: ProcessOptions = {}): Promise<ProcessResult> {
  const limit = options.limit ?? readBatchSize(env);
  const result: ProcessResult = {
    claimed: 0,
    sent: 0,
    failed: 0,
    deferred: 0,
    skipped: 0,
    stoppedReason: null,
  };

  if (!options.skipGate) {
    const gate = await checkSendAllowed(env);
    if (!gate.allowed) {
      result.stoppedReason = gate.reason;
      return result;
    }
  }

  await reclaimExpiredLeases(env);

  const recipients = await claimRecipients(env, limit);
  result.claimed = recipients.length;
  if (recipients.length === 0) {
    return result;
  }

  for (const recipient of recipients) {
    const outcome = await deliverOne(env, recipient, options);
    if (outcome === 'sent') result.sent += 1;
    else if (outcome === 'failed') result.failed += 1;
    else if (outcome === 'skipped') result.skipped += 1;
    else result.deferred += 1;
  }

  // Campaigns with nothing left to do are finalised.
  const campaignIds = [...new Set(recipients.map((r) => r.campaign_id))];
  for (const campaignId of campaignIds) {
    await finaliseCampaignIfComplete(env, campaignId);
  }

  return result;
}

type DeliveryOutcome = 'sent' | 'failed' | 'deferred' | 'skipped';

async function deliverOne(
  env: Env,
  recipient: ClaimedRecipient,
  options: ProcessOptions,
): Promise<DeliveryOutcome> {
  const campaign = await getCampaignRow(env.DB, recipient.campaign_id);
  if (!campaign || ['cancelled', 'paused', 'failed', 'completed'].includes(campaign.status)) {
    await releaseRecipient(env, recipient, 'skipped', 'campaign_not_active');
    return 'skipped';
  }

  // Defense in depth: the suppression list is re-checked immediately before
  // every send, not only at import/fan-out time.
  const suppression = await first<{ reason: string }>(
    env.DB,
    `SELECT reason FROM suppressions WHERE email = ?`,
    [recipient.email.toLowerCase()],
  );
  if (suppression) {
    await releaseRecipient(env, recipient, 'skipped', `suppressed:${suppression.reason}`);
    return 'skipped';
  }

  const contact = await first<{
    id: string;
    email: string;
    first_name: string | null;
    last_name: string | null;
    company: string | null;
    status: string;
    custom_fields: string;
  }>(
    env.DB,
    `SELECT id, email, first_name, last_name, company, status, custom_fields
       FROM contacts WHERE id = ?`,
    [recipient.contact_id],
  );

  if (!contact || contact.status !== 'subscribed') {
    await releaseRecipient(
      env,
      recipient,
      'skipped',
      contact ? `status:${contact.status}` : 'contact_missing',
    );
    return 'skipped';
  }

  const template = await getTemplateRow(env.DB, campaign.template_id);
  if (!template) {
    await failRecipient(env, recipient, 'Template no longer exists.', true);
    return 'failed';
  }

  const listIds = JSON.parse(campaign.list_ids) as string[];
  const listName = listIds.length
    ? ((
        await first<{ name: string }>(env.DB, `SELECT name FROM email_lists WHERE id = ?`, [
          listIds[0]!,
        ])
      )?.name ?? '')
    : '';

  const unsubscribeToken = await createUnsubscribeToken(env, contact.id);
  const unsubscribeUrl = `${env.APP_URL.replace(/\/$/, '')}/u/${unsubscribeToken}`;

  let customFields: Record<string, unknown> = {};
  try {
    customFields = JSON.parse(contact.custom_fields) as Record<string, unknown>;
  } catch {
    customFields = {};
  }

  const data = {
    first_name: contact.first_name ?? '',
    last_name: contact.last_name ?? '',
    email: contact.email,
    company: contact.company ?? '',
    list_name: listName,
    campaign_name: campaign.name,
    unsubscribe_url: unsubscribeUrl,
    ...customFields,
  };

  const rendered = renderEmail(
    { subject: campaign.subject, html: template.html, text: template.text },
    data,
  );
  const html = ensureUnsubscribeFooter(rendered.html, unsubscribeUrl, true);

  const dispatch = await dispatchMessage(
    env,
    {
      to: contact.email,
      from: { email: campaign.sender_email, name: campaign.sender_name },
      replyTo: campaign.reply_to ?? undefined,
      subject: rendered.subject,
      html,
      text: rendered.text,
      listUnsubscribe: buildListUnsubscribeHeader(env.APP_URL, unsubscribeToken),
      tags: [campaign.id],
      correlationId: recipient.id,
    },
    {
      requestId: options.requestId,
      fetchImpl: options.fetchImpl,
      // Campaign purpose decides provider eligibility: `marketing` never
      // routes through Microsoft 365 (see dispatcher.selectProvider).
      purpose: campaign.purpose === 'transactional' ? 'transactional' : 'marketing',
    },
  );

  const now = nowIso();

  if (dispatch.ok) {
    await run(
      env.DB,
      `UPDATE campaign_recipients
          SET status = 'sent', provider_id = ?, provider_message_id = ?,
              sent_at = ?, lease_until = NULL, lease_token = NULL, last_error = NULL, updated_at = ?
        WHERE id = ?`,
      [dispatch.providerId, dispatch.messageId ?? null, now, now, recipient.id],
    );
    await writeDeliveryLog(env, {
      recipientId: recipient.id,
      campaignId: recipient.campaign_id,
      providerId: dispatch.providerId,
      event: 'accepted',
      messageId: dispatch.messageId ?? null,
      email: recipient.email,
      detail: 'accepted by provider',
    });
    await refreshCampaignCounters(env.DB, recipient.campaign_id);
    return 'sent';
  }

  const error = dispatch.error ?? {
    code: 'unknown',
    message: 'Provider send failed.',
    permanent: false,
  };

  if (error.permanent) {
    await failRecipient(env, recipient, error.message, true);
    await writeDeliveryLog(env, {
      recipientId: recipient.id,
      campaignId: recipient.campaign_id,
      providerId: dispatch.providerId,
      event: 'failed',
      messageId: null,
      email: recipient.email,
      detail: `${error.code}: ${error.message}`,
    });
    await refreshCampaignCounters(env.DB, recipient.campaign_id);
    return 'failed';
  }

  if (recipient.attempt >= recipient.max_attempts) {
    await failRecipient(env, recipient, error.message, false);
    await writeDeliveryLog(env, {
      recipientId: recipient.id,
      campaignId: recipient.campaign_id,
      providerId: dispatch.providerId,
      event: 'failed',
      messageId: null,
      email: recipient.email,
      detail: `retries exhausted: ${error.code}: ${error.message}`,
    });
    await refreshCampaignCounters(env.DB, recipient.campaign_id);
    return 'failed';
  }

  const delay = backoffMs(recipient.attempt, error.retryAfterMs);
  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'pending',
            lease_until = NULL,
            lease_token = NULL,
            next_attempt_at = ?,
            last_error = ?,
            updated_at = ?
      WHERE id = ?`,
    [
      new Date(Date.now() + delay).toISOString(),
      `${error.code}: ${error.message}`.slice(0, 500),
      now,
      recipient.id,
    ],
  );
  await writeDeliveryLog(env, {
    recipientId: recipient.id,
    campaignId: recipient.campaign_id,
    providerId: dispatch.providerId,
    event: 'deferred',
    messageId: null,
    email: recipient.email,
    detail: `${error.code}: ${error.message} (retry in ${Math.round(delay / 1000)}s)`,
  });
  return 'deferred';
}

/** Exponential backoff with full jitter, capped at 15 minutes. */
export function backoffMs(attempt: number, providerHint?: number): number {
  if (providerHint && providerHint > 0) {
    return Math.min(providerHint, MAX_BACKOFF_MS);
  }
  const exponential = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
  return Math.floor(exponential * (0.5 + Math.random() * 0.5));
}

async function releaseRecipient(
  env: Env,
  recipient: ClaimedRecipient,
  status: 'skipped' | 'pending',
  reason: string,
): Promise<void> {
  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = ?, skip_reason = ?, lease_until = NULL, lease_token = NULL, updated_at = ?
      WHERE id = ?`,
    [status, status === 'skipped' ? reason : null, nowIso(), recipient.id],
  );
  if (status === 'skipped') {
    await refreshCampaignCounters(env.DB, recipient.campaign_id);
  }
}

async function failRecipient(
  env: Env,
  recipient: ClaimedRecipient,
  message: string,
  _permanent: boolean,
): Promise<void> {
  await run(
    env.DB,
    `UPDATE campaign_recipients
        SET status = 'failed', last_error = ?, lease_until = NULL, lease_token = NULL, updated_at = ?
      WHERE id = ?`,
    [message.slice(0, 500), nowIso(), recipient.id],
  );
}

async function writeDeliveryLog(
  env: Env,
  input: {
    recipientId: string;
    campaignId: string;
    providerId: string | null;
    event:
      | 'accepted'
      | 'delivered'
      | 'bounce'
      | 'complaint'
      | 'deferred'
      | 'failed'
      | 'open'
      | 'click'
      | 'unsubscribe';
    messageId: string | null;
    email: string;
    detail?: string;
  },
): Promise<void> {
  await run(
    env.DB,
    `INSERT INTO delivery_logs (id, campaign_recipient_id, campaign_id, provider_id, event, message_id, recipient_email, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      input.recipientId,
      input.campaignId,
      input.providerId,
      input.event,
      input.messageId,
      input.email,
      input.detail ?? null,
      nowIso(),
    ],
  );
}

export interface FinaliseResult {
  status: string;
  completed: boolean;
}

/** Marks a campaign completed/failed once its queue is drained. */
export async function finaliseCampaignIfComplete(
  env: Env,
  campaignId: string,
): Promise<FinaliseResult | null> {
  const campaign = await getCampaignRow(env.DB, campaignId);
  if (!campaign || !['queued', 'processing'].includes(campaign.status)) {
    return null;
  }

  const remaining = await first<{ n: number }>(
    env.DB,
    `SELECT count(*) AS n FROM campaign_recipients
      WHERE campaign_id = ? AND status IN ('pending', 'sending')`,
    [campaignId],
  );
  if ((remaining?.n ?? 0) > 0) {
    if (campaign.status === 'queued') {
      await setCampaignStatus(env.DB, campaignId, 'processing');
    }
    return null;
  }

  await refreshCampaignCounters(env.DB, campaignId);
  const stats = await first<{ sent: number; failed: number; total: number }>(
    env.DB,
    `SELECT
        sum(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
        sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        count(*) AS total
       FROM campaign_recipients WHERE campaign_id = ?`,
    [campaignId],
  );

  const sent = stats?.sent ?? 0;
  const failed = stats?.failed ?? 0;
  const total = stats?.total ?? 0;

  const finalStatus = total > 0 && sent === 0 && failed === total ? 'failed' : 'completed';
  await setCampaignStatus(env.DB, campaignId, finalStatus, { completedAt: nowIso() });

  return { status: finalStatus, completed: true };
}
