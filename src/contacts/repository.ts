import { all, first, run, type SqlParam } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { isValidEmail, normalizeEmail } from '../lib/email';
import { conflict, validationFailed } from '../lib/errors';
import { recordConsent } from '../compliance/consent';
import { addSuppression, suppressedEmails } from '../compliance/suppression';

export type ContactStatus = 'pending' | 'subscribed' | 'unsubscribed' | 'bounced' | 'complained';

export interface ContactRow {
  id: string;
  email: string;
  normalized_email: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  status: ContactStatus;
  tags: string;
  custom_fields: string;
  source: string | null;
  consent_at: string | null;
  consent_source: string | null;
  consent_ip: string | null;
  subscribed_at: string | null;
  unsubscribed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactView {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  status: ContactStatus;
  tags: string[];
  customFields: Record<string, unknown>;
  source: string | null;
  consentAt: string | null;
  consentSource: string | null;
  subscribedAt: string | null;
  unsubscribedAt: string | null;
  suppressed: boolean;
  suppressionReason: string | null;
  lists: Array<{ id: string; name: string }>;
  createdAt: string;
  updatedAt: string;
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function toContactView(row: ContactRow): ContactView {
  return {
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    company: row.company,
    status: row.status,
    tags: parseJson<string[]>(row.tags, []),
    customFields: parseJson<Record<string, unknown>>(row.custom_fields, {}),
    source: row.source,
    consentAt: row.consent_at,
    consentSource: row.consent_source,
    subscribedAt: row.subscribed_at,
    unsubscribedAt: row.unsubscribed_at,
    suppressed: false,
    suppressionReason: null,
    lists: [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Adds `lists` + suppression flags to a set of views in two extra queries. */
export async function enrichContacts(db: D1Database, views: ContactView[]): Promise<ContactView[]> {
  if (views.length === 0) return views;

  const ids = views.map((v) => v.id);
  const emails = views.map((v) => v.email);

  const listRows = await all<{ contact_id: string; id: string; name: string }>(
    db,
    `SELECT lm.contact_id, el.id, el.name
       FROM list_members lm
       JOIN email_lists el ON el.id = lm.list_id
      WHERE lm.contact_id IN (${ids.map(() => '?').join(', ')})
      ORDER BY el.name`,
    ids,
  );

  const sup = await suppressedEmails(db, emails);
  const byContact = new Map<string, Array<{ id: string; name: string }>>();
  for (const row of listRows) {
    const arr = byContact.get(row.contact_id) ?? [];
    arr.push({ id: row.id, name: row.name });
    byContact.set(row.contact_id, arr);
  }

  for (const view of views) {
    view.lists = byContact.get(view.id) ?? [];
    const suppression = sup.get(normalizeEmail(view.email));
    view.suppressed = Boolean(suppression);
    view.suppressionReason = suppression?.reason ?? null;
  }
  return views;
}

export interface ListContactsOptions {
  search?: string;
  status?: ContactStatus;
  listId?: string;
  tag?: string;
  page?: number;
  pageSize?: number;
  sort?: 'created_at' | 'email' | 'status';
  order?: 'asc' | 'desc';
  /** Restrict to a set of ids (used by campaign fan-out). */
  ids?: string[];
}

const SORTABLE: Record<string, string> = {
  created_at: 'c.created_at',
  email: 'c.normalized_email',
  status: 'c.status',
};

export async function listContacts(
  db: D1Database,
  options: ListContactsOptions = {},
): Promise<{ items: ContactView[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 25));
  const where: string[] = [];
  const params: string[] = [];

  if (options.search) {
    where.push(`(c.email LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ? OR c.company LIKE ?)`);
    const like = `%${options.search}%`;
    params.push(like, like, like, like);
  }
  if (options.status) {
    where.push('c.status = ?');
    params.push(options.status);
  }
  if (options.listId) {
    where.push(
      `EXISTS (SELECT 1 FROM list_members lm WHERE lm.contact_id = c.id AND lm.list_id = ?)`,
    );
    params.push(options.listId);
  }
  if (options.tag) {
    where.push(`EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?)`);
    params.push(options.tag);
  }
  if (options.ids && options.ids.length > 0) {
    where.push(`c.id IN (${options.ids.map(() => '?').join(', ')})`);
    params.push(...options.ids);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM contacts c ${whereSql}`,
    params,
  );

  const sortCol = SORTABLE[options.sort ?? 'created_at'] ?? 'c.created_at';
  const order = options.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await all<ContactRow>(
    db,
    `SELECT c.* FROM contacts c ${whereSql}
      ORDER BY ${sortCol} ${order}, c.id ASC
      LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  const views = await enrichContacts(db, rows.map(toContactView));

  return { items: views, total: total?.n ?? 0, page, pageSize };
}

export async function getContactRow(db: D1Database, id: string): Promise<ContactRow | null> {
  return first<ContactRow>(db, `SELECT * FROM contacts WHERE id = ?`, [id]);
}

export async function getContactByNormalizedEmail(
  db: D1Database,
  email: string,
): Promise<ContactRow | null> {
  return first<ContactRow>(db, `SELECT * FROM contacts WHERE normalized_email = ?`, [
    normalizeEmail(email),
  ]);
}

export async function getContactView(db: D1Database, id: string): Promise<ContactView | null> {
  const row = await getContactRow(db, id);
  if (!row) return null;
  const [view] = await enrichContacts(db, [toContactView(row)]);
  return view ?? null;
}

export interface CreateContactInput {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  tags?: string[];
  customFields?: Record<string, unknown>;
  source?: string | null;
  listIds?: string[];
  consent: {
    source: string;
    confirmed: boolean;
    ipAddress?: string | null;
    userAgent?: string | null;
  };
}

export interface CreateContactResult {
  contact: ContactView;
  created: boolean;
}

/**
 * Creates a contact, or returns the existing one when the address is already
 * known (duplicate detection is enforced by the unique index on
 * `normalized_email`, so this is race-safe).
 *
 * A contact is only marked `subscribed` when the caller documents consent.
 * Otherwise it is created as `pending` and never emailed.
 */
export async function createContact(
  db: D1Database,
  input: CreateContactInput,
): Promise<CreateContactResult> {
  const email = input.email.trim();
  if (!isValidEmail(email)) {
    throw validationFailed('The email address is not valid.', { field: 'email' });
  }
  const normalized = normalizeEmail(email);

  const existing = await getContactByNormalizedEmail(db, normalized);
  if (existing) {
    const view = await getContactView(db, existing.id);
    return { contact: view!, created: false };
  }

  const sup = await first<{ reason: string }>(
    db,
    `SELECT reason FROM suppressions WHERE email = ?`,
    [normalized],
  );
  if (sup) {
    throw conflict('This address is suppressed and cannot be added.', {
      suppressed: true,
      reason: sup.reason,
    });
  }

  const status: ContactStatus = input.consent.confirmed ? 'subscribed' : 'pending';
  const now = nowIso();
  const id = newId();

  await run(
    db,
    `INSERT INTO contacts (
        id, email, normalized_email, first_name, last_name, company, status, tags,
        custom_fields, source, consent_at, consent_source, consent_ip,
        subscribed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      email,
      normalized,
      input.firstName ?? null,
      input.lastName ?? null,
      input.company ?? null,
      status,
      JSON.stringify(input.tags ?? []),
      JSON.stringify(input.customFields ?? {}),
      input.source ?? null,
      input.consent.confirmed ? now : null,
      input.consent.confirmed ? input.consent.source : null,
      input.consent.ipAddress ?? null,
      input.consent.confirmed ? now : null,
      now,
      now,
    ],
  );

  for (const listId of input.listIds ?? []) {
    await run(
      db,
      `INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at) VALUES (?, ?, ?)`,
      [listId, id, now],
    );
  }

  await recordConsent(db, {
    contactId: id,
    action: input.consent.confirmed ? 'subscribed' : 'reconfirmed',
    source: input.consent.source,
    ipAddress: input.consent.ipAddress ?? null,
    userAgent: input.consent.userAgent ?? null,
    details: input.consent.confirmed
      ? 'created with documented consent'
      : 'created without confirmed consent (pending)',
  });

  const view = await getContactView(db, id);
  return { contact: view!, created: true };
}

export interface UpdateContactInput {
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  tags?: string[];
  customFields?: Record<string, unknown>;
  status?: ContactStatus;
  consent?: {
    source: string;
    confirmed: boolean;
    ipAddress?: string | null;
    userAgent?: string | null;
  };
}

export async function updateContact(
  db: D1Database,
  id: string,
  input: UpdateContactInput,
): Promise<ContactView> {
  const existing = await getContactRow(db, id);
  if (!existing) {
    throw validationFailed('Contact not found.', { field: 'id' });
  }

  const now = nowIso();
  const sets: string[] = [];
  const params: SqlParam[] = [];

  if (input.firstName !== undefined) {
    sets.push('first_name = ?');
    params.push(input.firstName);
  }
  if (input.lastName !== undefined) {
    sets.push('last_name = ?');
    params.push(input.lastName);
  }
  if (input.company !== undefined) {
    sets.push('company = ?');
    params.push(input.company);
  }
  if (input.tags !== undefined) {
    sets.push('tags = ?');
    params.push(JSON.stringify(input.tags.slice(0, 25)));
  }
  if (input.customFields !== undefined) {
    sets.push('custom_fields = ?');
    params.push(JSON.stringify(input.customFields));
  }

  if (input.status && input.status !== existing.status) {
    if (input.status === 'subscribed') {
      if (!input.consent?.confirmed) {
        throw validationFailed(
          'Subscribing a contact requires a documented consent source and confirmation.',
          { field: 'consent' },
        );
      }
      const sup = await first<{ reason: string }>(
        db,
        `SELECT reason FROM suppressions WHERE email = ?`,
        [existing.normalized_email],
      );
      if (sup) {
        throw conflict('This address is suppressed and cannot be re-subscribed.', {
          suppressed: true,
          reason: sup.reason,
        });
      }
      sets.push(
        'status = ?',
        'subscribed_at = COALESCE(subscribed_at, ?)',
        'unsubscribed_at = NULL',
      );
      params.push('subscribed', now);
      await recordConsent(db, {
        contactId: id,
        action: 'subscribed',
        source: input.consent!.source,
        ipAddress: input.consent!.ipAddress ?? null,
        userAgent: input.consent!.userAgent ?? null,
        details: 'manual status change',
      });
    } else if (input.status === 'unsubscribed') {
      sets.push('status = ?', 'unsubscribed_at = ?');
      params.push('unsubscribed', now);
      await addSuppression(db, {
        email: existing.email,
        reason: 'unsubscribe',
        contactId: id,
        source: 'manual',
        detail: 'manual status change',
      });
      await recordConsent(db, {
        contactId: id,
        action: 'unsubscribed',
        source: 'manual',
        details: 'manual status change',
      });
      await run(
        db,
        `UPDATE campaign_recipients SET status = 'skipped', skip_reason = 'unsubscribed', updated_at = ?
          WHERE contact_id = ? AND status IN ('pending', 'sending')`,
        [now, id],
      );
    } else {
      sets.push('status = ?');
      params.push(input.status);
    }
  }

  if (sets.length === 0) {
    const view = await getContactView(db, id);
    return view!;
  }

  sets.push('updated_at = ?');
  params.push(now, id);
  await run(db, `UPDATE contacts SET ${sets.join(', ')} WHERE id = ?`, params);

  const view = await getContactView(db, id);
  return view!;
}

export async function deleteContact(db: D1Database, id: string): Promise<boolean> {
  const row = await getContactRow(db, id);
  if (!row) return false;
  // Keep the suppression so a deleted contact cannot be re-imported later.
  await addSuppression(db, {
    email: row.email,
    reason: 'manual',
    contactId: null,
    source: 'contact_deleted',
    detail: 'contact record deleted; address remains suppressed',
  });
  const res = await run(db, `DELETE FROM contacts WHERE id = ?`, [id]);
  return (res.meta?.changes ?? 0) > 0;
}

export interface ContactStats {
  total: number;
  subscribed: number;
  pending: number;
  unsubscribed: number;
  bounced: number;
  complained: number;
}

export async function contactStats(db: D1Database): Promise<ContactStats> {
  const rows = await all<{ status: ContactStatus; n: number }>(
    db,
    `SELECT status, count(*) AS n FROM contacts GROUP BY status`,
  );
  const stats: ContactStats = {
    total: 0,
    subscribed: 0,
    pending: 0,
    unsubscribed: 0,
    bounced: 0,
    complained: 0,
  };
  for (const row of rows) {
    stats.total += row.n;
    stats[row.status] = row.n;
  }
  return stats;
}
