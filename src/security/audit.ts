import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';

export type ActorType = 'user' | 'system' | 'cron' | 'contact';

export interface AuditEntry {
  actorUserId?: string | null;
  actorType?: ActorType;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

/**
 * Writes an audit record. Auditing must never break the calling operation, so
 * failures are swallowed and logged instead of thrown.
 */
export async function audit(db: D1Database, entry: AuditEntry): Promise<void> {
  try {
    await run(
      db,
      `INSERT INTO audit_logs (id, actor_user_id, actor_type, action, target_type, target_id, metadata, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId(),
        entry.actorUserId ?? null,
        entry.actorType ?? 'user',
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        JSON.stringify(entry.metadata ?? {}),
        entry.ipAddress ?? null,
        nowIso(),
      ],
    );
  } catch (err) {
    console.error('audit_write_failed', entry.action, err);
  }
}

export interface AuditRow {
  id: string;
  actor_user_id: string | null;
  actor_type: ActorType;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: string;
  ip_address: string | null;
  created_at: string;
}

export interface AuditViewItem {
  id: string;
  actorUserId: string | null;
  actorType: ActorType;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
}

export function toAuditView(row: AuditRow): AuditViewItem {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(row.metadata) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    actorUserId: row.actor_user_id,
    actorType: row.actor_type,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    metadata,
    ipAddress: row.ip_address,
    createdAt: row.created_at,
  };
}

export interface ListAuditOptions {
  action?: string;
  page?: number;
  pageSize?: number;
}

export async function listAudit(
  db: D1Database,
  options: ListAuditOptions = {},
): Promise<{ items: AuditViewItem[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 25));
  const where: string[] = [];
  const params: string[] = [];

  if (options.action) {
    where.push('action = ?');
    params.push(options.action);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM audit_logs ${whereSql}`,
    params,
  );
  const rows = await all<AuditRow>(
    db,
    `SELECT * FROM audit_logs ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return {
    items: rows.map(toAuditView),
    total: totalRow?.n ?? 0,
    page,
    pageSize,
  };
}
