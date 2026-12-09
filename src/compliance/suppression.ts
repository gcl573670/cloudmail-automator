import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { normalizeEmail } from '../lib/email';

export type SuppressionReason =
  'unsubscribe' | 'hard_bounce' | 'complaint' | 'manual' | 'spam_report';

export interface SuppressionRow {
  id: string;
  email: string;
  reason: SuppressionReason;
  contact_id: string | null;
  source: string | null;
  detail: string | null;
  created_at: string;
}

export interface SuppressionView {
  id: string;
  email: string;
  reason: SuppressionReason;
  contactId: string | null;
  source: string | null;
  detail: string | null;
  createdAt: string;
}

export function toSuppressionView(row: SuppressionRow): SuppressionView {
  return {
    id: row.id,
    email: row.email,
    reason: row.reason,
    contactId: row.contact_id,
    source: row.source,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

/**
 * Adds an address to the suppression list.
 *
 * Idempotent: re-suppressing an address updates the reason only when the new
 * reason is "stronger" (a complaint outranks a manual note, for example) so a
 * later soft reason can never erase a hard one.
 */
export async function addSuppression(
  db: D1Database,
  input: {
    email: string;
    reason: SuppressionReason;
    contactId?: string | null;
    source?: string | null;
    detail?: string | null;
  },
): Promise<{ created: boolean }> {
  const email = normalizeEmail(input.email);
  const existing = await first<SuppressionRow>(db, `SELECT * FROM suppressions WHERE email = ?`, [
    email,
  ]);

  if (existing) {
    if (existing.reason !== input.reason && severity(input.reason) > severity(existing.reason)) {
      await run(
        db,
        `UPDATE suppressions SET reason = ?, detail = COALESCE(?, detail), contact_id = COALESCE(?, contact_id)
          WHERE email = ?`,
        [input.reason, input.detail ?? null, input.contactId ?? null, email],
      );
    }
    return { created: false };
  }

  await run(
    db,
    `INSERT INTO suppressions (id, email, reason, contact_id, source, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      newId(),
      email,
      input.reason,
      input.contactId ?? null,
      input.source ?? null,
      input.detail ?? null,
      nowIso(),
    ],
  );
  return { created: true };
}

function severity(reason: SuppressionReason): number {
  switch (reason) {
    case 'complaint':
    case 'spam_report':
      return 4;
    case 'hard_bounce':
      return 3;
    case 'unsubscribe':
      return 2;
    case 'manual':
      return 1;
    default:
      return 0;
  }
}

export async function removeSuppression(db: D1Database, id: string): Promise<boolean> {
  const res = await run(db, `DELETE FROM suppressions WHERE id = ?`, [id]);
  return (res.meta?.changes ?? 0) > 0;
}

export async function removeSuppressionByEmail(db: D1Database, email: string): Promise<boolean> {
  const res = await run(db, `DELETE FROM suppressions WHERE email = ?`, [normalizeEmail(email)]);
  return (res.meta?.changes ?? 0) > 0;
}

export async function getSuppression(
  db: D1Database,
  email: string,
): Promise<SuppressionRow | null> {
  return first<SuppressionRow>(db, `SELECT * FROM suppressions WHERE email = ?`, [
    normalizeEmail(email),
  ]);
}

export async function isSuppressed(db: D1Database, email: string): Promise<boolean> {
  const row = await first<{ n: number }>(
    db,
    `SELECT 1 AS n FROM suppressions WHERE email = ? LIMIT 1`,
    [normalizeEmail(email)],
  );
  return row !== null;
}

/** Bulk lookup used by imports and campaign fan-out. */
export async function suppressedEmails(
  db: D1Database,
  emails: string[],
): Promise<Map<string, SuppressionRow>> {
  const out = new Map<string, SuppressionRow>();
  const unique = [...new Set(emails.map(normalizeEmail))].filter(Boolean);
  // Chunked to stay well below D1's bound-parameter limit.
  const chunkSize = 100;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await all<SuppressionRow>(
      db,
      `SELECT * FROM suppressions WHERE email IN (${placeholders})`,
      chunk,
    );
    for (const row of rows) {
      out.set(row.email, row);
    }
  }
  return out;
}

export interface ListSuppressionsOptions {
  search?: string;
  reason?: SuppressionReason;
  page?: number;
  pageSize?: number;
}

export async function listSuppressions(
  db: D1Database,
  options: ListSuppressionsOptions = {},
): Promise<{ items: SuppressionView[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 25));
  const where: string[] = [];
  const params: string[] = [];

  if (options.search) {
    where.push('email LIKE ?');
    params.push(`%${options.search}%`);
  }
  if (options.reason) {
    where.push('reason = ?');
    params.push(options.reason);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM suppressions ${whereSql}`,
    params,
  );
  const rows = await all<SuppressionRow>(
    db,
    `SELECT * FROM suppressions ${whereSql}
      ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return {
    items: rows.map(toSuppressionView),
    total: total?.n ?? 0,
    page,
    pageSize,
  };
}

export async function countSuppressions(db: D1Database): Promise<number> {
  const row = await first<{ n: number }>(db, `SELECT count(*) AS n FROM suppressions`);
  return row?.n ?? 0;
}
