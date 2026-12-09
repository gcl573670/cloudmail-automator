import { all, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { extractEmail, isValidEmail, normalizeEmail } from '../lib/email';
import { parseCsv, mapHeaders, parseTags } from './csv';
import { getContactByNormalizedEmail, type ContactStatus } from './repository';
import { suppressedEmails } from '../compliance/suppression';
import { recordConsent } from '../compliance/consent';

export interface ImportConsent {
  source: string;
  confirmed: boolean;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface ImportContactsOptions {
  csv: string;
  listId?: string | null;
  /** Canonical field -> CSV header, e.g. `{ firstName: "first_name" }`. */
  columnMap?: Record<string, string>;
  consent: ImportConsent;
  /** When true, known addresses get their profile fields refreshed. */
  updateExisting?: boolean;
  delimiter?: string;
  /** Rows to skip from the start of the file (chunked imports). */
  offset?: number;
  /**
   * Maximum rows processed in this call. Workers' free plan allows 10 ms of
   * CPU per request, so large files are imported in chunks; the response
   * reports how many rows are `remaining`.
   */
  limit?: number;
}

export interface ImportRowError {
  line: number;
  email?: string;
  reason: 'missing_email' | 'invalid_email' | 'suppressed' | 'duplicate_in_file' | 'already_exists';
}

export interface ImportContactsResult {
  total: number;
  processed: number;
  remaining: number;
  imported: number;
  updated: number;
  duplicates: number;
  suppressed: number;
  invalid: number;
  subscribed: number;
  pending: number;
  addedToList: number;
  errors: ImportRowError[];
}

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const DEFAULT_IMPORT_LIMIT = 2000;

type CanonicalField =
  'email' | 'firstName' | 'lastName' | 'company' | 'tags' | 'consentSource' | 'status';

/**
 * Imports contacts from a CSV document.
 *
 * Compliance rules enforced here:
 *   * suppressed addresses are counted and skipped — never re-subscribed
 *   * contacts are only marked `subscribed` when consent was documented
 *     (`consent.confirmed === true`), otherwise they become `pending`
 *   * duplicates (in file or in the database) are detected by normalised
 *     address, so `Ada@Example.com` and `ada@example.com` are one person
 */
export async function importContacts(
  db: D1Database,
  options: ImportContactsOptions,
): Promise<ImportContactsResult> {
  const csv = options.csv;
  if (new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
    throw new Error('CSV exceeds the 5 MB import limit.');
  }

  const parsed = parseCsv(csv, options.delimiter);
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(5000, Math.max(1, options.limit ?? DEFAULT_IMPORT_LIMIT));
  const window = parsed.rows.slice(offset, offset + limit);

  const result: ImportContactsResult = {
    total: parsed.rows.length,
    processed: window.length,
    remaining: Math.max(0, parsed.rows.length - offset - window.length),
    imported: 0,
    updated: 0,
    duplicates: 0,
    suppressed: 0,
    invalid: 0,
    subscribed: 0,
    pending: 0,
    addedToList: 0,
    errors: [],
  };

  if (parsed.headers.length === 0) {
    return result;
  }

  // --- column resolution ---------------------------------------------------
  const auto = mapHeaders(parsed.headers);
  const columnIndex: Partial<Record<CanonicalField, number>> = {};
  const customColumns: Array<{ index: number; key: string }> = [];

  auto.forEach((canonical, idx) => {
    if (!canonical) return;
    if (canonical.startsWith('custom:')) {
      customColumns.push({ index: idx, key: canonical.slice(7) });
      return;
    }
    const field = canonical as CanonicalField;
    if (columnIndex[field] === undefined) {
      columnIndex[field] = idx;
    }
  });

  // Explicit column map wins over auto-detection.
  if (options.columnMap) {
    for (const [field, header] of Object.entries(options.columnMap)) {
      if (!header) continue;
      const idx = parsed.headers.findIndex((h) => h.toLowerCase() === String(header).toLowerCase());
      if (idx >= 0) {
        (columnIndex as Record<string, number>)[field] = idx;
      }
    }
  }

  if (columnIndex.email === undefined) {
    throw new Error(
      'No email column found. Map a column to "email" or include a header named email/e-mail/address.',
    );
  }

  const emailIdx = columnIndex.email;
  const now = nowIso();
  const seen = new Set<string>();

  // --- suppression pre-check ------------------------------------------------
  const emailsInFile = window
    .map((row) => normalizeEmail(extractEmail(row[emailIdx] ?? '')))
    .filter(Boolean);
  const suppressions = await suppressedEmails(db, emailsInFile);

  for (let i = 0; i < window.length; i += 1) {
    const row = window[i]!;
    const line = offset + i + 2; // 1-based, plus header row
    const rawEmail = (row[emailIdx] ?? '').trim();
    if (!rawEmail) {
      result.invalid += 1;
      result.errors.push({ line, reason: 'missing_email' });
      continue;
    }

    const email = extractEmail(rawEmail);
    if (!isValidEmail(email)) {
      result.invalid += 1;
      result.errors.push({ line, email, reason: 'invalid_email' });
      continue;
    }

    const normalized = normalizeEmail(email);
    if (seen.has(normalized)) {
      result.duplicates += 1;
      result.errors.push({ line, email, reason: 'duplicate_in_file' });
      continue;
    }
    seen.add(normalized);

    if (suppressions.has(normalized)) {
      result.suppressed += 1;
      result.errors.push({ line, email, reason: 'suppressed' });
      continue;
    }

    const valueAt = (field: CanonicalField): string | null => {
      const idx = columnIndex[field];
      if (idx === undefined) return null;
      const v = (row[idx] ?? '').trim();
      return v === '' ? null : v;
    };

    const firstName = valueAt('firstName');
    const lastName = valueAt('lastName');
    const company = valueAt('company');
    const tagsRaw = valueAt('tags');
    const consentSource = valueAt('consentSource') ?? options.consent.source;
    const tags = tagsRaw ? parseTags(tagsRaw) : [];

    const customFields: Record<string, unknown> = {};
    for (const col of customColumns) {
      const v = (row[col.index] ?? '').trim();
      if (v !== '') {
        customFields[col.key] = v;
      }
    }

    const existing = await getContactByNormalizedEmail(db, normalized);

    if (existing) {
      if (!options.updateExisting) {
        result.duplicates += 1;
        result.errors.push({ line, email, reason: 'already_exists' });
        continue;
      }
      await run(
        db,
        `UPDATE contacts
            SET first_name = COALESCE(?, first_name),
                last_name  = COALESCE(?, last_name),
                company    = COALESCE(?, company),
                tags       = CASE WHEN ? = '[]' THEN tags ELSE ? END,
                custom_fields = CASE WHEN ? = '{}' THEN custom_fields ELSE ? END,
                updated_at = ?
          WHERE id = ?`,
        [
          firstName,
          lastName,
          company,
          JSON.stringify(tags),
          JSON.stringify(tags),
          JSON.stringify(customFields),
          JSON.stringify(customFields),
          now,
          existing.id,
        ],
      );
      result.updated += 1;
      if (options.listId) {
        const added = await run(
          db,
          `INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at) VALUES (?, ?, ?)`,
          [options.listId, existing.id, now],
        );
        if ((added.meta?.changes ?? 0) > 0) {
          result.addedToList += 1;
        }
      }
      continue;
    }

    const status: ContactStatus = options.consent.confirmed ? 'subscribed' : 'pending';
    const id = newId();
    const consentAt = options.consent.confirmed ? now : null;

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
        firstName,
        lastName,
        company,
        status,
        JSON.stringify(tags),
        JSON.stringify(customFields),
        consentSource,
        consentAt,
        consentAt ? consentSource : null,
        options.consent.ipAddress ?? null,
        consentAt,
        now,
        now,
      ],
    );

    await recordConsent(db, {
      contactId: id,
      action: options.consent.confirmed ? 'subscribed' : 'reconfirmed',
      source: consentSource,
      ipAddress: options.consent.ipAddress ?? null,
      userAgent: options.consent.userAgent ?? null,
      details: options.consent.confirmed
        ? 'csv import with documented consent'
        : 'csv import without confirmed consent (pending)',
    });

    if (options.listId) {
      await run(
        db,
        `INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at) VALUES (?, ?, ?)`,
        [options.listId, id, now],
      );
      result.addedToList += 1;
    }

    result.imported += 1;
    if (status === 'subscribed') {
      result.subscribed += 1;
    } else {
      result.pending += 1;
    }
  }

  return result;
}

export interface ExportRow {
  email: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  status: string;
  tags: string;
  source: string | null;
  consent_at: string | null;
  created_at: string;
  suppression_reason: string | null;
}

export async function fetchContactsForExport(
  db: D1Database,
  options: { listId?: string | null; status?: ContactStatus },
): Promise<ExportRow[]> {
  const where: string[] = [];
  const params: string[] = [];

  if (options.listId) {
    where.push(
      `EXISTS (SELECT 1 FROM list_members lm WHERE lm.contact_id = c.id AND lm.list_id = ?)`,
    );
    params.push(options.listId);
  }
  if (options.status) {
    where.push('c.status = ?');
    params.push(options.status);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  return all<ExportRow>(
    db,
    `SELECT c.email, c.first_name, c.last_name, c.company, c.status, c.tags,
            c.source, c.consent_at, c.created_at,
            (SELECT s.reason FROM suppressions s WHERE s.email = c.normalized_email) AS suppression_reason
       FROM contacts c
       ${whereSql}
      ORDER BY c.created_at ASC
      LIMIT 50000`,
    params,
  );
}
