import type { Env } from '../env';
import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { normalizeEmail } from '../lib/email';
import { addSuppression } from './suppression';
import { markHardEvent } from './consent';
import { processUnsubscribe } from './unsubscribe';
import { refreshCampaignCounters } from '../campaigns/repository';

/**
 * Inbound delivery events from providers.
 *
 * Design:
 *   * the raw payload is stored first and applied later by the reconcile cron,
 *     so a slow or broken provider can never block the webhook response
 *   * `(provider, event_key)` is unique, so provider retries are idempotent
 *   * signature validity is recorded; events that fail verification are stored
 *     and then ignored rather than silently dropped
 */

export type WebhookEventType =
  | 'delivered'
  | 'bounce'
  | 'hard_bounce'
  | 'complaint'
  | 'deferred'
  | 'failed'
  | 'open'
  | 'click'
  | 'unsubscribe';

export interface NormalizedWebhookEvent {
  type: WebhookEventType;
  email: string;
  messageId?: string | null;
  /** Provider-specific identifier used for idempotency. */
  eventKey: string;
  hard?: boolean;
  detail?: string;
  occurredAt?: string;
  raw?: Record<string, unknown>;
}

export interface StoreResult {
  stored: boolean;
  duplicate: boolean;
  id: string;
}

export async function storeWebhookEvent(
  env: Env,
  provider: string,
  event: NormalizedWebhookEvent,
  signatureValid: boolean,
): Promise<StoreResult> {
  const id = newId();
  try {
    await run(
      env.DB,
      `INSERT INTO webhook_events (id, provider, event_key, payload, signature_valid, status, received_at)
       VALUES (?, ?, ?, ?, ?, 'received', ?)`,
      [id, provider, event.eventKey, JSON.stringify(event), signatureValid ? 1 : 0, nowIso()],
    );
    return { stored: true, duplicate: false, id };
  } catch (err) {
    if (String(err).toLowerCase().includes('unique')) {
      const existing = await first<{ id: string }>(
        env.DB,
        `SELECT id FROM webhook_events WHERE provider = ? AND event_key = ?`,
        [provider, event.eventKey],
      );
      return { stored: false, duplicate: true, id: existing?.id ?? id };
    }
    throw err;
  }
}

export interface ProcessWebhooksResult {
  processed: number;
  failed: number;
  ignored: number;
}

/** Applies stored webhook events. Called by the reconcile cron. */
export async function processPendingWebhooks(env: Env, limit = 50): Promise<ProcessWebhooksResult> {
  const rows = await all<{
    id: string;
    provider: string;
    payload: string;
    signature_valid: number;
  }>(
    env.DB,
    `SELECT id, provider, payload, signature_valid
       FROM webhook_events
      WHERE status = 'received'
      ORDER BY received_at ASC
      LIMIT ?`,
    [limit],
  );

  const result: ProcessWebhooksResult = { processed: 0, failed: 0, ignored: 0 };

  for (const row of rows) {
    try {
      if (row.signature_valid !== 1) {
        await setWebhookStatus(env, row.id, 'ignored', 'signature verification failed');
        result.ignored += 1;
        continue;
      }

      const event = JSON.parse(row.payload) as NormalizedWebhookEvent;
      const applied = await applyEvent(env, event);

      await setWebhookStatus(
        env,
        row.id,
        applied ? 'processed' : 'ignored',
        applied ? null : 'no matching recipient or contact',
      );
      if (applied) {
        result.processed += 1;
      } else {
        result.ignored += 1;
      }
    } catch (err) {
      await setWebhookStatus(
        env,
        row.id,
        'failed',
        err instanceof Error ? err.message : String(err),
      );
      result.failed += 1;
    }
  }

  return result;
}

async function setWebhookStatus(
  env: Env,
  id: string,
  status: 'processed' | 'ignored' | 'failed',
  error: string | null,
): Promise<void> {
  await run(
    env.DB,
    `UPDATE webhook_events SET status = ?, error = ?, processed_at = ? WHERE id = ?`,
    [status, error ? error.slice(0, 500) : null, nowIso(), id],
  );
}

/**
 * Applies a single normalised event to the database.
 * Returns `true` when something was actually updated.
 */
export async function applyEvent(env: Env, event: NormalizedWebhookEvent): Promise<boolean> {
  const email = normalizeEmail(event.email);
  if (!email) {
    return false;
  }

  const contact = await first<{ id: string; status: string }>(
    env.DB,
    `SELECT id, status FROM contacts WHERE normalized_email = ?`,
    [email],
  );

  const recipient = event.messageId
    ? await first<{ id: string; campaign_id: string }>(
        env.DB,
        `SELECT id, campaign_id FROM campaign_recipients WHERE provider_message_id = ?`,
        [event.messageId],
      )
    : null;

  const logEvent = async (
    kind:
      | 'delivered'
      | 'bounce'
      | 'complaint'
      | 'deferred'
      | 'failed'
      | 'open'
      | 'click'
      | 'unsubscribe',
    detail: string,
  ) => {
    await run(
      env.DB,
      `INSERT INTO delivery_logs (id, campaign_recipient_id, campaign_id, provider_id, event, message_id, recipient_email, detail, occurred_at, raw)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [
        newId(),
        recipient?.id ?? null,
        recipient?.campaign_id ?? null,
        kind,
        event.messageId ?? null,
        email,
        detail.slice(0, 500),
        event.occurredAt ?? nowIso(),
        JSON.stringify(event.raw ?? {}),
      ],
    );
    if (recipient) {
      await refreshCampaignCounters(env.DB, recipient.campaign_id);
    }
  };

  switch (event.type) {
    case 'delivered':
      await logEvent('delivered', event.detail ?? 'delivered');
      return true;

    case 'bounce': {
      const hard = event.hard === true;
      if (contact && hard) {
        await markHardEvent(env.DB, contact.id, 'hard_bounce', 'webhook', event.detail ?? null);
      }
      await logEvent('bounce', event.detail ?? (hard ? 'hard bounce' : 'soft bounce'));
      if (recipient && hard) {
        await run(
          env.DB,
          `UPDATE campaign_recipients SET status = 'failed', last_error = ?, updated_at = ?
            WHERE id = ? AND status <> 'sent'`,
          [`hard bounce: ${event.detail ?? ''}`.slice(0, 500), nowIso(), recipient.id],
        );
      }
      return true;
    }

    case 'hard_bounce': {
      if (contact) {
        await markHardEvent(env.DB, contact.id, 'hard_bounce', 'webhook', event.detail ?? null);
      }
      await logEvent('bounce', event.detail ?? 'hard bounce');
      if (recipient) {
        await run(
          env.DB,
          `UPDATE campaign_recipients SET status = 'failed', last_error = ?, updated_at = ?
            WHERE id = ? AND status <> 'sent'`,
          ['hard bounce'.slice(0, 500), nowIso(), recipient.id],
        );
      }
      return true;
    }

    case 'complaint': {
      if (contact) {
        await markHardEvent(env.DB, contact.id, 'complaint', 'webhook', event.detail ?? null);
      }
      await logEvent('complaint', event.detail ?? 'spam complaint');
      if (recipient) {
        await run(
          env.DB,
          `UPDATE campaign_recipients SET status = 'skipped', skip_reason = 'complaint', updated_at = ?
            WHERE id = ? AND status IN ('pending', 'sending')`,
          [nowIso(), recipient.id],
        );
      }
      // A complaint also suppresses the address even if no contact row exists.
      await addSuppression(env.DB, {
        email,
        reason: 'complaint',
        contactId: contact?.id ?? null,
        source: 'webhook',
        detail: event.detail ?? null,
      });
      return true;
    }

    case 'unsubscribe': {
      if (contact) {
        await processUnsubscribe(env, {
          contactId: contact.id,
          source: 'webhook',
          reason: event.detail ?? 'provider unsubscribe event',
        });
      } else {
        await addSuppression(env.DB, {
          email,
          reason: 'unsubscribe',
          source: 'webhook',
          detail: event.detail ?? null,
        });
      }
      await logEvent('unsubscribe', event.detail ?? 'unsubscribe event');
      return true;
    }

    case 'deferred':
      await logEvent('deferred', event.detail ?? 'deferred by provider');
      return true;

    case 'failed': {
      if (contact && event.hard) {
        await markHardEvent(env.DB, contact.id, 'hard_bounce', 'webhook', event.detail ?? null);
      }
      await logEvent('failed', event.detail ?? 'delivery failed');
      if (recipient) {
        await run(
          env.DB,
          `UPDATE campaign_recipients SET status = 'failed', last_error = ?, updated_at = ?
            WHERE id = ? AND status <> 'sent'`,
          [(event.detail ?? 'provider reported failure').slice(0, 500), nowIso(), recipient.id],
        );
      }
      return true;
    }

    case 'open':
      await logEvent('open', event.detail ?? 'open');
      return true;

    case 'click':
      await logEvent('click', event.detail ?? 'click');
      return true;

    default:
      return false;
  }
}

/**
 * Brevo event payload normaliser.
 * https://developers.brevo.com/docs/transactional-email-webhooks
 */
export function normalizeBrevoEvent(
  payload: Record<string, unknown>,
  eventKeyOverride?: string,
): NormalizedWebhookEvent | null {
  const event = String(payload['event'] ?? '').toLowerCase();
  const email = String(payload['email'] ?? '').toLowerCase();
  if (!event || !email) return null;

  const messageId =
    (payload['message-id'] as string | undefined) ??
    (payload['messageId'] as string | undefined) ??
    null;

  const type = mapProviderEvent(event);
  if (!type) return null;

  const hard =
    event === 'hard_bounce' ||
    (event === 'bounce' && String(payload['reason'] ?? '').includes('hard'));

  return {
    type,
    email,
    messageId,
    eventKey:
      eventKeyOverride ?? `${messageId ?? 'no-id'}:${event}:${String(payload['date'] ?? '')}`,
    hard,
    detail: String(payload['reason'] ?? payload['diagnostic'] ?? event),
    occurredAt: payload['date']
      ? new Date(Number(payload['date']) * 1000).toISOString()
      : undefined,
    raw: payload,
  };
}

/**
 * Mailjet event payload normaliser.
 * https://dev.mailjet.com/email-api/v3-event-webhook/
 */
export function normalizeMailjetEvent(
  payload: Record<string, unknown>,
  eventKeyOverride?: string,
): NormalizedWebhookEvent | null {
  const event = String(payload['event'] ?? '').toLowerCase();
  const email = String(payload['email'] ?? '').toLowerCase();
  if (!event || !email) return null;

  const messageId =
    (payload['MessageID'] as string | undefined) ??
    (payload['message-id'] as string | undefined) ??
    null;
  const type = mapProviderEvent(event);
  if (!type) return null;

  const hard = event === 'hard_bounce';

  return {
    type,
    email,
    messageId,
    eventKey:
      eventKeyOverride ??
      `${messageId ?? 'no-id'}:${event}:${String(payload['id'] ?? payload['timestamp'] ?? '')}`,
    hard,
    detail: String(payload['error'] ?? payload['errormsg'] ?? event),
    occurredAt:
      typeof payload['timestamp'] === 'number'
        ? new Date(Number(payload['timestamp']) * 1000).toISOString()
        : undefined,
    raw: payload,
  };
}

function mapProviderEvent(event: string): WebhookEventType | null {
  switch (event) {
    case 'delivered':
    case 'delivery':
      return 'delivered';
    case 'hard_bounce':
      return 'hard_bounce';
    case 'bounce':
      return 'bounce';
    case 'spam':
    case 'spamreport':
    case 'complaint':
      return 'complaint';
    case 'deferred':
    case 'soft_bounce':
      return 'deferred';
    case 'failed':
    case 'reject':
      return 'failed';
    case 'open':
      return 'open';
    case 'click':
      return 'click';
    case 'unsubscribed':
    case 'unsubscribe':
      return 'unsubscribe';
    default:
      return null;
  }
}
