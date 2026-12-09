import type { Env } from '../env';
import { nowIso } from '../lib/ids';
import { first } from '../database/db';
import { consumeRateLimit } from '../security/rateLimit';
import { getAdapter, isMicrosoftSlug, type ProviderAdapter } from './registry';
import {
  runnableProviders,
  recordProviderSend,
  recordProviderFailure,
  sentTodayForProviders,
  setProviderThrottle,
  parseConfig,
  type RunnableProvider,
} from './providerRepo';
import { buildCapacityReport, type CapacityReport } from './capacity';
import type {
  MessagePurpose,
  OutboundMessage,
  ProviderError,
  SendResult,
  SmtpSessionLike,
} from './providers/types';

export interface SelectedProvider {
  provider: RunnableProvider;
  adapter: ProviderAdapter;
}

export interface SelectProviderOptions {
  report?: CapacityReport;
  /**
   * What the message is for. Defaults to the conservative value: an unknown
   * purpose is treated as `marketing`, which excludes providers whose
   * acceptable-use policy forbids bulk marketing (Microsoft 365).
   */
  purpose?: MessagePurpose;
}

/**
 * Reasons that mean Microsoft *enforced* against this account (as opposed to
 * ordinary rate limiting). While any Microsoft provider carries an active
 * hold with one of these reasons, ALL Microsoft providers are skipped:
 * switching to another Microsoft account to keep sending would be evading
 * the enforcement, which this platform never does.
 */
const MICROSOFT_ENFORCEMENT_REASONS: ReadonlySet<string> = new Set([
  'policy_blocked',
  'quota_exceeded',
]);

/** Microsoft enforcement windows (rolling 24h quota, day-long policy blocks). */
const MICROSOFT_POLICY_HOLD_MS = 24 * 60 * 60 * 1000;
const MICROSOFT_QUOTA_HOLD_MS = 60 * 60 * 1000;

/**
 * Picks the provider that will send the next message.
 *
 * Selection order:
 *   1. enabled + credentials present + not marked unhealthy
 *   2. outside any active provider-specific throttle window
 *   3. eligible for the message's purpose (marketing never uses Microsoft 365)
 *   4. still has remaining *configured* daily capacity
 *   5. has not exceeded its per-minute rate limit
 *   6. lowest `priority` number wins (ties broken by name for determinism)
 *
 * Microsoft-specific rules (applied in addition to the above):
 *   * all Microsoft providers share one aggregate daily ceiling — the most
 *     conservative configured Microsoft daily limit — so multiple Microsoft
 *     accounts are never rotated to multiply throughput;
 *   * an active enforcement hold (policy block or quota) on any Microsoft
 *     account stops every Microsoft account for the hold window.
 *
 * Providers without a configured daily limit are skipped on purpose: an
 * unknown limit must never be treated as unlimited.
 */
export async function selectProvider(
  env: Env,
  options: SelectProviderOptions = {},
): Promise<SelectedProvider | null> {
  const purpose: MessagePurpose = options.purpose ?? 'marketing';
  const capacity = options.report ?? (await buildCapacityReport(env));
  const runnable = await runnableProviders(env.DB, env);
  if (runnable.length === 0) {
    return null;
  }

  const now = Date.now();
  const microsoftRows = runnable.filter((candidate) => isMicrosoftSlug(candidate.row.slug));

  let microsoftHoldActive = false;
  let microsoftCeiling: number | null = null;
  let microsoftUsedToday = 0;

  if (microsoftRows.length > 0) {
    microsoftHoldActive = microsoftRows.some(
      (candidate) =>
        candidate.row.throttle_until !== null &&
        Date.parse(candidate.row.throttle_until) > now &&
        MICROSOFT_ENFORCEMENT_REASONS.has(candidate.row.throttle_reason ?? ''),
    );

    const configuredLimits = microsoftRows
      .map((candidate) => candidate.row.daily_limit)
      .filter((value): value is number => value !== null && value > 0);
    microsoftCeiling = configuredLimits.length > 0 ? Math.min(...configuredLimits) : 0;
    microsoftUsedToday = await sentTodayForProviders(
      env.DB,
      microsoftRows.map((candidate) => candidate.row.id),
    );
  }

  const capacityBySlug = new Map(capacity.providers.map((p) => [p.slug, p]));

  for (const candidate of runnable) {
    const adapter = getAdapter(candidate.row.slug);
    if (!adapter) continue;

    // Purpose routing: Microsoft 365 is for authorized correspondence and
    // business notifications only — never for bulk marketing newsletters.
    if (purpose === 'marketing' && adapter.capabilities.supportsBulkMarketing === false) {
      continue;
    }

    // Provider-specific throttle window (Microsoft rate limiting, and any
    // future per-provider hold).
    if (candidate.row.throttle_until !== null && Date.parse(candidate.row.throttle_until) > now) {
      continue;
    }

    if (isMicrosoftSlug(candidate.row.slug)) {
      if (microsoftHoldActive) continue;
      if (microsoftCeiling === null || microsoftUsedToday >= microsoftCeiling) continue;
    }

    const cap = capacityBySlug.get(candidate.row.slug);
    if (!cap) continue;
    if (cap.healthStatus === 'unhealthy') continue;
    if (cap.availableToday <= 0) continue;

    if (candidate.row.rate_limit_per_minute && candidate.row.rate_limit_per_minute > 0) {
      const rl = await consumeRateLimit(env.DB, `provider:${candidate.row.slug}:send`, {
        limit: candidate.row.rate_limit_per_minute,
        windowMs: 60_000,
      });
      if (!rl.allowed) {
        continue;
      }
    }

    return { provider: candidate, adapter };
  }

  return null;
}

export interface DispatchOptions {
  requestId?: string;
  /** Set to `false` to skip usage bookkeeping (test sends). */
  recordUsage?: boolean;
  /** Injected transport, used by tests to mock provider APIs. */
  fetchImpl?: typeof fetch;
  /**
   * Test seam: replaces the `cloudflare:sockets` SMTP session factory so the
   * Microsoft SMTP transport can be exercised without opening a socket.
   */
  smtpFactory?: () => Promise<SmtpSessionLike>;
  /** Conservative default: `marketing` (see {@link SelectProviderOptions}). */
  purpose?: MessagePurpose;
}

/**
 * Records Microsoft throttling / enforcement on the provider row so the next
 * selection honours it. Never opens a second Microsoft account instead.
 */
async function applyMicrosoftHold(
  env: Env,
  row: { id: string },
  error: ProviderError,
): Promise<void> {
  const now = Date.now();
  if (error.code === 'policy_blocked') {
    const holdMs = Math.max(MICROSOFT_POLICY_HOLD_MS, error.retryAfterMs ?? 0);
    await setProviderThrottle(env.DB, row.id, {
      untilIso: new Date(now + holdMs).toISOString(),
      reason: 'policy_blocked',
    });
    return;
  }
  if (error.code === 'quota_exceeded') {
    const holdMs = Math.max(MICROSOFT_QUOTA_HOLD_MS, error.retryAfterMs ?? 0);
    await setProviderThrottle(env.DB, row.id, {
      untilIso: new Date(now + holdMs).toISOString(),
      reason: 'quota_exceeded',
    });
    return;
  }
  if (error.code === 'rate_limited') {
    const holdMs = Math.max(60_000, error.retryAfterMs ?? 0);
    await setProviderThrottle(env.DB, row.id, {
      untilIso: new Date(now + holdMs).toISOString(),
      reason: 'rate_limited',
    });
  }
}

/**
 * Sends one message through the best available provider and records the
 * outcome. Returns a normalised result; never throws.
 */
export async function dispatchMessage(
  env: Env,
  message: OutboundMessage,
  options: DispatchOptions = {},
): Promise<SendResult & { providerId: string | null }> {
  const selection = await selectProvider(env, { purpose: options.purpose ?? 'marketing' });
  if (!selection) {
    return {
      ok: false,
      providerSlug: 'none',
      providerId: null,
      error: {
        code: 'no_provider_capacity',
        message:
          'No enabled provider with credentials and remaining configured capacity is available.',
        permanent: false,
        retryAfterMs: 60_000,
      },
    };
  }

  const { provider, adapter } = selection;
  const started = Date.now();

  const result = await adapter.send(message, {
    credential: provider.credentials.credential,
    credential2: provider.credentials.credential2,
    region: provider.credentials.region,
    env,
    providerId: provider.row.id,
    fetchImpl: options.fetchImpl,
    smtpFactory: options.smtpFactory,
    requestId: options.requestId,
    config: parseConfig(provider.row.config),
  });

  const durationMs = Date.now() - started;

  if (options.recordUsage !== false) {
    if (result.ok) {
      await recordProviderSend(env.DB, provider.row.id, 1);
    } else {
      await recordProviderFailure(env.DB, provider.row.id);
    }
  }

  if (!result.ok && result.error) {
    if (isMicrosoftSlug(provider.row.slug)) {
      await applyMicrosoftHold(env, provider.row, result.error);
    }
    if (result.error.permanent && result.error.code === 'auth_failed') {
      // Permanent credential/content problems degrade the provider so the next
      // message is routed elsewhere instead of failing the same way.
      await markProviderUnhealthy(env, provider.row.id, result.error.message);
    }
  }

  return { ...result, providerId: provider.row.id, durationMs };
}

export async function markProviderUnhealthy(
  env: Env,
  providerId: string,
  detail: string,
): Promise<void> {
  const { run } = await import('../database/db');
  await run(
    env.DB,
    `UPDATE providers SET health_status = 'unhealthy', last_health_at = ?,
        last_health_detail = ?, updated_at = ? WHERE id = ?`,
    [nowIso(), detail.slice(0, 500), nowIso(), providerId],
  );
}

/**
 * Runs the provider health check and persists the result.
 * Returns `null` when the provider has no credential (reported honestly).
 */
export async function runProviderHealthCheck(
  env: Env,
  providerId: string,
  fetchImpl?: typeof fetch,
): Promise<{ status: string; detail: string } | null> {
  const { getProviderRow, setProviderHealth, resolveCredentials } = await import('./providerRepo');
  const row = await getProviderRow(env.DB, providerId);
  if (!row) return null;

  const adapter = getAdapter(row.slug);
  if (!adapter) {
    await setProviderHealth(env.DB, row.id, 'unknown', 'No adapter registered.');
    return { status: 'unknown', detail: 'No adapter registered.' };
  }

  const config = parseConfig(row.config);
  const credentials = resolveCredentials(env, row.slug, config);
  if (!credentials) {
    await setProviderHealth(env.DB, row.id, 'disabled', `Missing Worker secret for ${row.slug}.`);
    return {
      status: 'disabled',
      detail: `Missing Worker secret (${row.slug}).`,
    };
  }

  const health = await adapter.checkHealth({
    credential: credentials.credential,
    credential2: credentials.credential2,
    region: credentials.region,
    fetchImpl,
    config,
    env,
    providerId: row.id,
  });

  await setProviderHealth(env.DB, row.id, health.status, health.detail);
  return { status: health.status, detail: health.detail };
}

/** Reads a single campaign row quickly (used on hot paths). */
export async function campaignTemplateId(
  db: D1Database,
  campaignId: string,
): Promise<string | null> {
  const row = await first<{ template_id: string }>(
    db,
    `SELECT template_id FROM campaigns WHERE id = ?`,
    [campaignId],
  );
  return row?.template_id ?? null;
}
