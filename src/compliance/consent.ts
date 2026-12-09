import { run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { addSuppression } from './suppression';

export type ConsentAction = 'subscribed' | 'unsubscribed' | 'reconfirmed' | 'suppressed';

export interface ConsentInput {
  contactId: string;
  action: ConsentAction;
  source: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  details?: string | null;
}

/** Writes a consent history row. Consent trail is append-only by design. */
export async function recordConsent(db: D1Database, input: ConsentInput): Promise<void> {
  await run(
    db,
    `INSERT INTO consent_records (id, contact_id, action, source, ip_address, user_agent, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      input.contactId,
      input.action,
      input.source,
      input.ipAddress ?? null,
      input.userAgent ?? null,
      input.details ?? null,
      nowIso(),
    ],
  );
}

/**
 * Marks a contact as subscribed.
 *
 * Refuses to act when the address is suppressed: an import, a manual edit or
 * an API call can never resurrect a suppressed recipient.
 */
export async function markSubscribed(
  db: D1Database,
  contactId: string,
  consent: {
    source: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    details?: string | null;
  },
): Promise<{ ok: boolean; reason?: 'suppressed' }> {
  const row = await db
    .prepare(`SELECT email FROM contacts WHERE id = ?`)
    .bind(contactId)
    .first<{ email: string }>();
  if (!row) {
    return { ok: false, reason: 'suppressed' };
  }

  const sup = await db
    .prepare(`SELECT 1 AS n FROM suppressions WHERE email = ?`)
    .bind(row.email.toLowerCase())
    .first();
  if (sup) {
    return { ok: false, reason: 'suppressed' };
  }

  const now = nowIso();
  await run(
    db,
    `UPDATE contacts
        SET status = 'subscribed',
            subscribed_at = COALESCE(subscribed_at, ?),
            consent_at = ?,
            consent_source = ?,
            consent_ip = COALESCE(?, consent_ip),
            unsubscribed_at = NULL,
            updated_at = ?
      WHERE id = ?`,
    [now, now, consent.source, consent.ipAddress ?? null, now, contactId],
  );
  await recordConsent(db, {
    contactId,
    action: 'subscribed',
    source: consent.source,
    ipAddress: consent.ipAddress ?? null,
    userAgent: consent.userAgent ?? null,
    details: consent.details ?? null,
  });
  return { ok: true };
}

/**
 * Unsubscribes a contact and suppresses the address.
 * Idempotent: calling it twice is a no-op the second time.
 */
export async function markUnsubscribed(
  db: D1Database,
  contactId: string,
  consent: {
    source: string;
    reason?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    details?: string | null;
  },
): Promise<{ email: string | null; changed: boolean }> {
  const row = await db
    .prepare(`SELECT email FROM contacts WHERE id = ?`)
    .bind(contactId)
    .first<{ email: string }>();
  if (!row) {
    return { email: null, changed: false };
  }

  const now = nowIso();
  const res = await run(
    db,
    `UPDATE contacts
        SET status = 'unsubscribed',
            unsubscribed_at = ?,
            updated_at = ?
      WHERE id = ? AND status <> 'unsubscribed'`,
    [now, now, contactId],
  );
  const changed = (res.meta?.changes ?? 0) > 0;

  await addSuppression(db, {
    email: row.email,
    reason: 'unsubscribe',
    contactId,
    source: consent.source,
    detail: consent.reason ?? consent.details ?? null,
  });

  if (changed) {
    await recordConsent(db, {
      contactId,
      action: 'unsubscribed',
      source: consent.source,
      ipAddress: consent.ipAddress ?? null,
      userAgent: consent.userAgent ?? null,
      details: consent.details ?? consent.reason ?? null,
    });
  }

  return { email: row.email, changed };
}

/** Applies a provider-reported bounce/complaint to the contact + suppression. */
export async function markHardEvent(
  db: D1Database,
  contactId: string,
  event: 'hard_bounce' | 'complaint',
  source: string,
  detail?: string | null,
): Promise<void> {
  const row = await db
    .prepare(`SELECT email FROM contacts WHERE id = ?`)
    .bind(contactId)
    .first<{ email: string }>();
  if (!row) {
    return;
  }

  const status = event === 'hard_bounce' ? 'bounced' : 'complained';
  const now = nowIso();
  await run(
    db,
    `UPDATE contacts SET status = ?, updated_at = ? WHERE id = ? AND status IN ('subscribed', 'pending')`,
    [status, now, contactId],
  );
  await addSuppression(db, {
    email: row.email,
    reason: event,
    contactId,
    source,
    detail: detail ?? null,
  });
  await recordConsent(db, {
    contactId,
    action: 'suppressed',
    source,
    details: detail ?? event,
  });
}
