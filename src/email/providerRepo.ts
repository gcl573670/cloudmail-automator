import { all, first, run, type SqlParam } from '../database/db';
import { newId, nowIso, todayIso, monthIso } from '../lib/ids';
import type { Env } from '../env';
import type { HealthStatus } from './providers/types';
import { secretsForProvider, getAdapter } from './registry';

export interface ProviderRow {
  id: string;
  slug: string;
  name: string;
  enabled: number;
  priority: number;
  config: string;
  secret_ref: string | null;
  daily_limit: number | null;
  monthly_limit: number | null;
  rate_limit_per_minute: number | null;
  health_status: HealthStatus;
  last_health_at: string | null;
  last_health_detail: string | null;
  last_error: string | null;
  /** Provider-specific throttle window (Microsoft throttling/enforcement). */
  throttle_until: string | null;
  throttle_reason: string | null;
  /** When the pre-activation verification checklist last passed. */
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProviderView {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  priority: number;
  config: Record<string, unknown>;
  secretRef: string | null;
  hasCredential: boolean;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  rateLimitPerMinute: number | null;
  healthStatus: HealthStatus;
  lastHealthAt: string | null;
  lastHealthDetail: string | null;
  lastError: string | null;
  /** Active provider-specific throttle window, if any. */
  throttleUntil: string | null;
  throttleReason: string | null;
  verifiedAt: string | null;
  sentToday: number;
  sentThisMonth: number;
  remainingToday: number | null;
  createdAt: string;
  updatedAt: string;
}

export function parseConfig(value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function toProviderView(
  row: ProviderRow,
  usage: { sentToday: number; sentThisMonth: number },
): ProviderView {
  const remainingToday =
    row.daily_limit === null ? null : Math.max(0, row.daily_limit - usage.sentToday);

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    enabled: row.enabled === 1,
    priority: row.priority,
    config: parseConfig(row.config),
    secretRef: row.secret_ref,
    hasCredential: false,
    dailyLimit: row.daily_limit,
    monthlyLimit: row.monthly_limit,
    rateLimitPerMinute: row.rate_limit_per_minute,
    healthStatus: row.health_status,
    lastHealthAt: row.last_health_at,
    lastHealthDetail: row.last_health_detail,
    lastError: row.last_error,
    throttleUntil: row.throttle_until,
    throttleReason: row.throttle_reason,
    verifiedAt: row.verified_at,
    sentToday: usage.sentToday,
    sentThisMonth: usage.sentThisMonth,
    remainingToday,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Reads a Worker secret without ever returning it to the client. */
export function readSecret(env: Env, name: string): string | undefined {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function providerHasCredential(
  env: Env,
  slug: string,
  config?: Record<string, unknown> | null,
): boolean {
  const names = secretsForProvider(slug, config);
  if (names.length === 0) return false;
  return names.every((name) => Boolean(readSecret(env, name)));
}

export interface ResolvedCredentials {
  credential: string;
  credential2?: string;
  region?: string;
}

/**
 * Resolves credentials for an adapter, or `null` when any is missing.
 * `config` matters for transport-dependent providers (Microsoft: Graph needs
 * the Entra app registration, SMTP needs mailbox credentials).
 */
export function resolveCredentials(
  env: Env,
  slug: string,
  config?: Record<string, unknown> | null,
): ResolvedCredentials | null {
  const names = secretsForProvider(slug, config);
  if (names.length === 0) return null;
  const first = readSecret(env, names[0]!);
  if (!first) return null;

  const out: ResolvedCredentials = { credential: first };
  if (names[1]) {
    const second = readSecret(env, names[1]);
    if (!second) return null;
    out.credential2 = second;
  }
  if (slug === 'ses') {
    out.region = readSecret(env, 'AWS_SES_REGION') ?? 'us-east-1';
  }
  return out;
}

async function usageSummary(
  db: D1Database,
  providerIds: string[],
): Promise<Map<string, { sentToday: number; sentThisMonth: number }>> {
  const out = new Map<string, { sentToday: number; sentThisMonth: number }>();
  if (providerIds.length === 0) return out;

  const placeholders = providerIds.map(() => '?').join(', ');
  const today = todayIso();
  const month = monthIso();

  const rows = await all<{ provider_id: string; sent: number }>(
    db,
    `SELECT provider_id, SUM(sent_count) AS sent
       FROM provider_usage
      WHERE provider_id IN (${placeholders}) AND usage_day = ?
      GROUP BY provider_id`,
    [...providerIds, today],
  );
  for (const row of rows) {
    out.set(row.provider_id, { sentToday: row.sent, sentThisMonth: 0 });
  }

  const monthRows = await all<{ provider_id: string; sent: number }>(
    db,
    `SELECT provider_id, SUM(sent_count) AS sent
       FROM provider_usage
      WHERE provider_id IN (${placeholders}) AND usage_day LIKE ?
      GROUP BY provider_id`,
    [...providerIds, `${month}%`],
  );
  for (const row of monthRows) {
    const entry = out.get(row.provider_id) ?? { sentToday: 0, sentThisMonth: 0 };
    entry.sentThisMonth = row.sent;
    out.set(row.provider_id, entry);
  }

  return out;
}

export async function listProviderRows(db: D1Database): Promise<ProviderRow[]> {
  return all<ProviderRow>(db, `SELECT * FROM providers ORDER BY priority ASC, name ASC`);
}

export async function listProviders(db: D1Database, env: Env): Promise<ProviderView[]> {
  const rows = await listProviderRows(db);
  const usage = await usageSummary(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((row) => {
    const view = toProviderView(row, usage.get(row.id) ?? { sentToday: 0, sentThisMonth: 0 });
    view.hasCredential = providerHasCredential(env, row.slug, view.config);
    return view;
  });
}

export async function getProviderRowBySlug(
  db: D1Database,
  slug: string,
): Promise<ProviderRow | null> {
  return first<ProviderRow>(db, `SELECT * FROM providers WHERE slug = ?`, [slug]);
}

export async function getProviderRow(db: D1Database, id: string): Promise<ProviderRow | null> {
  return first<ProviderRow>(db, `SELECT * FROM providers WHERE id = ?`, [id]);
}

export async function getProviderView(
  db: D1Database,
  env: Env,
  id: string,
): Promise<ProviderView | null> {
  const row = await getProviderRow(db, id);
  if (!row) return null;
  const usage = await usageSummary(db, [row.id]);
  const view = toProviderView(row, usage.get(row.id) ?? { sentToday: 0, sentThisMonth: 0 });
  view.hasCredential = providerHasCredential(env, row.slug, view.config);
  return view;
}

export interface UpdateProviderInput {
  enabled?: boolean;
  priority?: number;
  config?: Record<string, unknown>;
  dailyLimit?: number | null;
  monthlyLimit?: number | null;
  rateLimitPerMinute?: number | null;
}

export async function updateProvider(
  db: D1Database,
  id: string,
  input: UpdateProviderInput,
): Promise<ProviderRow> {
  const existing = await getProviderRow(db, id);
  if (!existing) {
    throw new Error('Provider not found');
  }

  const sets: string[] = [];
  const params: SqlParam[] = [];

  if (input.enabled !== undefined) {
    sets.push('enabled = ?');
    params.push(input.enabled ? 1 : 0);
  }
  if (input.priority !== undefined) {
    sets.push('priority = ?');
    params.push(Math.max(0, Math.min(1000, Math.floor(input.priority))));
  }
  if (input.config !== undefined) {
    sets.push('config = ?');
    params.push(JSON.stringify(input.config));
  }
  if (input.dailyLimit !== undefined) {
    sets.push('daily_limit = ?');
    params.push(input.dailyLimit === null ? null : Math.max(0, Math.floor(input.dailyLimit)));
  }
  if (input.monthlyLimit !== undefined) {
    sets.push('monthly_limit = ?');
    params.push(input.monthlyLimit === null ? null : Math.max(0, Math.floor(input.monthlyLimit)));
  }
  if (input.rateLimitPerMinute !== undefined) {
    sets.push('rate_limit_per_minute = ?');
    params.push(
      input.rateLimitPerMinute === null ? null : Math.max(1, Math.floor(input.rateLimitPerMinute)),
    );
  }

  if (sets.length === 0) {
    return existing;
  }

  sets.push('updated_at = ?');
  params.push(nowIso(), id);
  await run(db, `UPDATE providers SET ${sets.join(', ')} WHERE id = ?`, params);
  return (await getProviderRow(db, id))!;
}

export async function setProviderHealth(
  db: D1Database,
  id: string,
  status: HealthStatus,
  detail: string,
): Promise<void> {
  await run(
    db,
    `UPDATE providers
        SET health_status = ?, last_health_at = ?, last_health_detail = ?, updated_at = ?
      WHERE id = ?`,
    [status, nowIso(), detail.slice(0, 500), nowIso(), id],
  );
}

/**
 * Increments the usage counter for today.
 * `provider_usage` is the single source of truth for "actual successful
 * delivery counts" — never estimates.
 */
export async function recordProviderSend(
  db: D1Database,
  providerId: string,
  delta = 1,
): Promise<void> {
  const day = todayIso();
  await run(
    db,
    `INSERT INTO provider_usage (id, provider_id, usage_day, sent_count, failed_count, bounce_count, complaint_count, updated_at)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?)
     ON CONFLICT (provider_id, usage_day) DO UPDATE SET
       sent_count = sent_count + excluded.sent_count,
       updated_at = excluded.updated_at`,
    [newId(), providerId, day, delta, nowIso()],
  );
}

export async function recordProviderFailure(db: D1Database, providerId: string): Promise<void> {
  const day = todayIso();
  await run(
    db,
    `INSERT INTO provider_usage (id, provider_id, usage_day, sent_count, failed_count, bounce_count, complaint_count, updated_at)
     VALUES (?, ?, ?, 0, 1, 0, 0, ?)
     ON CONFLICT (provider_id, usage_day) DO UPDATE SET
       failed_count = failed_count + 1,
       updated_at = excluded.updated_at`,
    [newId(), providerId, day, nowIso()],
  );
}

export async function usageForDay(
  db: D1Database,
  providerId: string,
  day = todayIso(),
): Promise<{ sent: number; failed: number }> {
  const row = await first<{ sent_count: number; failed_count: number }>(
    db,
    `SELECT sent_count, failed_count FROM provider_usage WHERE provider_id = ? AND usage_day = ?`,
    [providerId, day],
  );
  return { sent: row?.sent_count ?? 0, failed: row?.failed_count ?? 0 };
}

export async function usageForMonth(
  db: D1Database,
  providerId: string,
  month = monthIso(),
): Promise<number> {
  const row = await first<{ sent: number }>(
    db,
    `SELECT COALESCE(SUM(sent_count), 0) AS sent FROM provider_usage
      WHERE provider_id = ? AND usage_day LIKE ?`,
    [providerId, `${month}%`],
  );
  return row?.sent ?? 0;
}

/** Global (all providers) sent count for a given day. */
export async function totalSentOnDay(db: D1Database, day = todayIso()): Promise<number> {
  const row = await first<{ sent: number }>(
    db,
    `SELECT COALESCE(SUM(sent_count), 0) AS sent FROM provider_usage WHERE usage_day = ?`,
    [day],
  );
  return row?.sent ?? 0;
}

export async function totalSentInMonth(db: D1Database, month = monthIso()): Promise<number> {
  const row = await first<{ sent: number }>(
    db,
    `SELECT COALESCE(SUM(sent_count), 0) AS sent FROM provider_usage WHERE usage_day LIKE ?`,
    [`${month}%`],
  );
  return row?.sent ?? 0;
}

/** Enriches a provider row with everything adapters need to run. */
export interface RunnableProvider {
  row: ProviderRow;
  credentials: ResolvedCredentials;
}

export async function runnableProviders(db: D1Database, env: Env): Promise<RunnableProvider[]> {
  const rows = await all<ProviderRow>(
    db,
    `SELECT * FROM providers
      WHERE enabled = 1
      ORDER BY priority ASC, name ASC`,
  );
  const out: RunnableProvider[] = [];
  for (const row of rows) {
    if (!getAdapter(row.slug)) continue;
    const credentials = resolveCredentials(env, row.slug, parseConfig(row.config));
    if (!credentials) continue;
    out.push({ row, credentials });
  }
  return out;
}

/**
 * Opens (or closes) a provider-specific throttle window.
 *
 * Microsoft uses this for two distinct purposes:
 *   * `rate_limited`      — a short window honouring Retry-After (this row),
 *   * `policy_blocked` /
 *     `quota_exceeded`    — an enforcement hold (24h default). The router
 *       treats these as a hold on ALL Microsoft providers, so the platform
 *       never rotates to a second Microsoft account to continue sending.
 */
export async function setProviderThrottle(
  db: D1Database,
  id: string,
  input: { untilIso: string | null; reason: string | null },
): Promise<void> {
  await run(
    db,
    `UPDATE providers SET throttle_until = ?, throttle_reason = ?, updated_at = ? WHERE id = ?`,
    [input.untilIso, input.reason, nowIso(), id],
  );
}

/** Sent counts for a set of provider ids on one day (Microsoft aggregate). */
export async function sentTodayForProviders(
  db: D1Database,
  providerIds: string[],
  day = todayIso(),
): Promise<number> {
  if (providerIds.length === 0) return 0;
  const placeholders = providerIds.map(() => '?').join(', ');
  const row = await first<{ sent: number }>(
    db,
    `SELECT COALESCE(SUM(sent_count), 0) AS sent FROM provider_usage
      WHERE provider_id IN (${placeholders}) AND usage_day = ?`,
    [...providerIds, day],
  );
  return row?.sent ?? 0;
}
