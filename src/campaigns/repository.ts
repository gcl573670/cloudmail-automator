import { all, first, run, type SqlParam } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { conflict, notFound, validationFailed } from '../lib/errors';
import type { MessagePurpose } from '../email/providers/types';

export type CampaignStatus =
  'draft' | 'scheduled' | 'queued' | 'processing' | 'paused' | 'completed' | 'failed' | 'cancelled';

export type CampaignPurpose = MessagePurpose;

export interface CampaignRow {
  id: string;
  name: string;
  subject: string;
  template_id: string;
  list_ids: string;
  sender_name: string;
  sender_email: string;
  reply_to: string | null;
  /** What the campaign is for; decides which providers may carry it. */
  purpose: string;
  status: CampaignStatus;
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  paused_at: string | null;
  cancel_reason: string | null;
  error_message: string | null;
  idempotency_key: string | null;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  skipped_count: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CampaignView {
  id: string;
  name: string;
  subject: string;
  templateId: string;
  templateName?: string;
  listIds: string[];
  lists: Array<{ id: string; name: string }>;
  senderName: string;
  senderEmail: string;
  replyTo: string | null;
  /** `marketing` campaigns never route through Microsoft 365. */
  purpose: CampaignPurpose;
  status: CampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  pausedAt: string | null;
  cancelReason: string | null;
  errorMessage: string | null;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  skippedCount: number;
  progress: { processed: number; total: number; percent: number };
  createdAt: string;
  updatedAt: string;
}

function parseListIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function toCampaignView(row: CampaignRow): CampaignView {
  const processed = row.sent_count + row.failed_count + row.skipped_count;
  return {
    id: row.id,
    name: row.name,
    subject: row.subject,
    templateId: row.template_id,
    listIds: parseListIds(row.list_ids),
    lists: [],
    senderName: row.sender_name,
    senderEmail: row.sender_email,
    replyTo: row.reply_to,
    // Conservative default: an unreadable/absent purpose is treated as
    // `marketing`, which excludes providers that forbid bulk marketing.
    purpose: row.purpose === 'transactional' ? 'transactional' : 'marketing',
    status: row.status,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    pausedAt: row.paused_at,
    cancelReason: row.cancel_reason,
    errorMessage: row.error_message,
    totalRecipients: row.total_recipients,
    sentCount: row.sent_count,
    failedCount: row.failed_count,
    skippedCount: row.skipped_count,
    progress: {
      processed,
      total: row.total_recipients,
      percent: row.total_recipients > 0 ? Math.round((processed / row.total_recipients) * 100) : 0,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Adds list/template display names and keeps `lists` in sync. */
export async function enrichCampaigns(
  db: D1Database,
  views: CampaignView[],
): Promise<CampaignView[]> {
  if (views.length === 0) return views;

  const templateIds = [...new Set(views.map((v) => v.templateId))];
  const listIds = [...new Set(views.flatMap((v) => v.listIds))];

  const templates = new Map<string, string>();
  if (templateIds.length > 0) {
    const rows = await all<{ id: string; name: string }>(
      db,
      `SELECT id, name FROM templates WHERE id IN (${templateIds.map(() => '?').join(', ')})`,
      templateIds,
    );
    for (const row of rows) templates.set(row.id, row.name);
  }

  const lists = new Map<string, string>();
  if (listIds.length > 0) {
    const rows = await all<{ id: string; name: string }>(
      db,
      `SELECT id, name FROM email_lists WHERE id IN (${listIds.map(() => '?').join(', ')})`,
      listIds,
    );
    for (const row of rows) lists.set(row.id, row.name);
  }

  for (const view of views) {
    view.templateName = templates.get(view.templateId);
    view.lists = view.listIds
      .map((id) => ({ id, name: lists.get(id) ?? 'Unknown list' }))
      .filter((l) => l.name !== 'Unknown list' || view.listIds.length > 0);
  }
  return views;
}

export async function getCampaignRow(db: D1Database, id: string): Promise<CampaignRow | null> {
  return first<CampaignRow>(db, `SELECT * FROM campaigns WHERE id = ?`, [id]);
}

export async function getCampaignView(db: D1Database, id: string): Promise<CampaignView | null> {
  const row = await getCampaignRow(db, id);
  if (!row) return null;
  const [view] = await enrichCampaigns(db, [toCampaignView(row)]);
  return view ?? null;
}

export interface ListCampaignsOptions {
  status?: CampaignStatus;
  search?: string;
  page?: number;
  pageSize?: number;
}

export async function listCampaigns(
  db: D1Database,
  options: ListCampaignsOptions = {},
): Promise<{ items: CampaignView[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 25));
  const where: string[] = [];
  const params: string[] = [];

  if (options.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  if (options.search) {
    where.push('(name LIKE ? OR subject LIKE ?)');
    params.push(`%${options.search}%`, `%${options.search}%`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM campaigns ${whereSql}`,
    params,
  );
  const rows = await all<CampaignRow>(
    db,
    `SELECT * FROM campaigns ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return {
    items: await enrichCampaigns(db, rows.map(toCampaignView)),
    total: total?.n ?? 0,
    page,
    pageSize,
  };
}

export interface CreateCampaignInput {
  name: string;
  subject: string;
  templateId: string;
  listIds: string[];
  senderName: string;
  senderEmail: string;
  replyTo?: string | null;
  /** Defaults to the conservative `marketing`. */
  purpose?: CampaignPurpose;
  idempotencyKey?: string | null;
  createdBy?: string | null;
}

export async function createCampaign(
  db: D1Database,
  input: CreateCampaignInput,
): Promise<CampaignView> {
  if (!input.name?.trim()) {
    throw validationFailed('Campaign name is required.', { field: 'name' });
  }
  if (!input.subject?.trim()) {
    throw validationFailed('Campaign subject is required.', { field: 'subject' });
  }
  if (!input.templateId) {
    throw validationFailed('Select an email template.', { field: 'templateId' });
  }
  if (!input.listIds || input.listIds.length === 0) {
    throw validationFailed('Select at least one email list.', { field: 'listIds' });
  }
  if (!input.senderEmail?.trim()) {
    throw validationFailed('Sender email is required.', { field: 'senderEmail' });
  }

  const template = await first<{ id: string }>(db, `SELECT id FROM templates WHERE id = ?`, [
    input.templateId,
  ]);
  if (!template) {
    throw validationFailed('The selected template no longer exists.', {
      field: 'templateId',
    });
  }

  const placeholders = input.listIds.map(() => '?').join(', ');
  const found = await all<{ id: string }>(
    db,
    `SELECT id FROM email_lists WHERE id IN (${placeholders})`,
    input.listIds,
  );
  if (found.length !== input.listIds.length) {
    throw validationFailed('One or more selected lists no longer exist.', {
      field: 'listIds',
    });
  }

  // Idempotency: the same key always returns the same campaign.
  if (input.idempotencyKey) {
    const existing = await first<CampaignRow>(
      db,
      `SELECT * FROM campaigns WHERE idempotency_key = ?`,
      [input.idempotencyKey],
    );
    if (existing) {
      const [view] = await enrichCampaigns(db, [toCampaignView(existing)]);
      return view!;
    }
  }

  const id = newId();
  const now = nowIso();
  try {
    await run(
      db,
      `INSERT INTO campaigns (
          id, name, subject, template_id, list_ids, sender_name, sender_email, reply_to,
          purpose, status, idempotency_key, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
      [
        id,
        input.name.trim(),
        input.subject.trim(),
        input.templateId,
        JSON.stringify(input.listIds),
        input.senderName.trim(),
        input.senderEmail.trim(),
        input.replyTo?.trim() || null,
        input.purpose === 'transactional' ? 'transactional' : 'marketing',
        input.idempotencyKey ?? null,
        input.createdBy ?? null,
        now,
        now,
      ],
    );
  } catch (err) {
    if (String(err).includes('UNIQUE') && input.idempotencyKey) {
      const existing = await first<CampaignRow>(
        db,
        `SELECT * FROM campaigns WHERE idempotency_key = ?`,
        [input.idempotencyKey],
      );
      if (existing) {
        const [view] = await enrichCampaigns(db, [toCampaignView(existing)]);
        return view!;
      }
    }
    throw err;
  }

  return (await getCampaignView(db, id))!;
}

export interface UpdateCampaignInput {
  name?: string;
  subject?: string;
  templateId?: string;
  listIds?: string[];
  senderName?: string;
  senderEmail?: string;
  replyTo?: string | null;
  purpose?: CampaignPurpose;
  scheduledAt?: string | null;
}

const EDITABLE_STATUSES: CampaignStatus[] = ['draft', 'scheduled'];

export async function updateCampaign(
  db: D1Database,
  id: string,
  input: UpdateCampaignInput,
): Promise<CampaignView> {
  const existing = await getCampaignRow(db, id);
  if (!existing) {
    throw notFound('Campaign not found.');
  }
  if (!EDITABLE_STATUSES.includes(existing.status)) {
    throw conflict(`A campaign in "${existing.status}" status can no longer be edited.`, {
      status: existing.status,
    });
  }

  const sets: string[] = [];
  const params: SqlParam[] = [];

  if (input.name !== undefined) {
    sets.push('name = ?');
    params.push(input.name.trim());
  }
  if (input.subject !== undefined) {
    sets.push('subject = ?');
    params.push(input.subject.trim());
  }
  if (input.templateId !== undefined) {
    const template = await first(db, `SELECT 1 AS n FROM templates WHERE id = ?`, [
      input.templateId,
    ]);
    if (!template) {
      throw validationFailed('The selected template no longer exists.', {
        field: 'templateId',
      });
    }
    sets.push('template_id = ?');
    params.push(input.templateId);
  }
  if (input.listIds !== undefined) {
    if (input.listIds.length === 0) {
      throw validationFailed('Select at least one email list.', { field: 'listIds' });
    }
    sets.push('list_ids = ?');
    params.push(JSON.stringify(input.listIds));
  }
  if (input.senderName !== undefined) {
    sets.push('sender_name = ?');
    params.push(input.senderName.trim());
  }
  if (input.senderEmail !== undefined) {
    sets.push('sender_email = ?');
    params.push(input.senderEmail.trim());
  }
  if (input.replyTo !== undefined) {
    sets.push('reply_to = ?');
    params.push(input.replyTo?.trim() || null);
  }
  if (input.purpose !== undefined) {
    sets.push('purpose = ?');
    params.push(input.purpose === 'transactional' ? 'transactional' : 'marketing');
  }
  if (input.scheduledAt !== undefined) {
    sets.push('scheduled_at = ?');
    params.push(input.scheduledAt);
  }

  if (sets.length === 0) {
    return (await getCampaignView(db, id))!;
  }

  sets.push('updated_at = ?');
  params.push(nowIso(), id);
  await run(db, `UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`, params);

  return (await getCampaignView(db, id))!;
}

export async function setCampaignStatus(
  db: D1Database,
  id: string,
  status: CampaignStatus,
  patch: Partial<{
    scheduledAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    pausedAt: string | null;
    cancelReason: string | null;
    errorMessage: string | null;
    totalRecipients: number;
  }> = {},
): Promise<void> {
  const sets = ['status = ?', 'updated_at = ?'];
  const params: Array<string | number | null> = [status, nowIso()];

  if (patch.scheduledAt !== undefined) {
    sets.push('scheduled_at = ?');
    params.push(patch.scheduledAt);
  }
  if (patch.startedAt !== undefined) {
    sets.push('started_at = ?');
    params.push(patch.startedAt);
  }
  if (patch.completedAt !== undefined) {
    sets.push('completed_at = ?');
    params.push(patch.completedAt);
  }
  if (patch.pausedAt !== undefined) {
    sets.push('paused_at = ?');
    params.push(patch.pausedAt);
  }
  if (patch.cancelReason !== undefined) {
    sets.push('cancel_reason = ?');
    params.push(patch.cancelReason);
  }
  if (patch.errorMessage !== undefined) {
    sets.push('error_message = ?');
    params.push(patch.errorMessage);
  }
  if (patch.totalRecipients !== undefined) {
    sets.push('total_recipients = ?');
    params.push(patch.totalRecipients);
  }

  params.push(id);
  await run(db, `UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`, params);
}

export async function deleteCampaign(db: D1Database, id: string): Promise<void> {
  const row = await getCampaignRow(db, id);
  if (!row) {
    throw notFound('Campaign not found.');
  }
  if (!['draft', 'cancelled', 'failed'].includes(row.status)) {
    throw conflict('Only draft, cancelled or failed campaigns can be deleted. Cancel it first.', {
      status: row.status,
    });
  }
  await run(db, `DELETE FROM campaigns WHERE id = ?`, [id]);
}

/** Recomputes the aggregate counters from `campaign_recipients`. */
export async function refreshCampaignCounters(db: D1Database, id: string): Promise<void> {
  await run(
    db,
    `UPDATE campaigns SET
        sent_count = (SELECT count(*) FROM campaign_recipients WHERE campaign_id = ? AND status = 'sent'),
        failed_count = (SELECT count(*) FROM campaign_recipients WHERE campaign_id = ? AND status = 'failed'),
        skipped_count = (SELECT count(*) FROM campaign_recipients WHERE campaign_id = ? AND status = 'skipped'),
        updated_at = ?
      WHERE id = ?`,
    [id, id, id, nowIso(), id],
  );
}

export interface CampaignStatusCounts {
  total: number;
  draft: number;
  scheduled: number;
  queued: number;
  processing: number;
  paused: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export async function campaignStatusCounts(db: D1Database): Promise<CampaignStatusCounts> {
  const rows = await all<{ status: CampaignStatus; n: number }>(
    db,
    `SELECT status, count(*) AS n FROM campaigns GROUP BY status`,
  );
  const counts: CampaignStatusCounts = {
    total: 0,
    draft: 0,
    scheduled: 0,
    queued: 0,
    processing: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const row of rows) {
    counts.total += row.n;
    counts[row.status] = row.n;
  }
  return counts;
}
