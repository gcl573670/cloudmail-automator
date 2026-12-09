import type { Env } from '../env';
import { nowIso } from '../lib/ids';
import { first } from '../database/db';
import { consumeRateLimit } from '../security/rateLimit';
import { getAdapter, type ProviderAdapter } from './registry';
import {
  runnableProviders,
  recordProviderSend,
  recordProviderFailure,
  type RunnableProvider,
} from './providerRepo';
import { buildCapacityReport, type CapacityReport } from './capacity';
import type { OutboundMessage, SendResult } from './providers/types';

export interface SelectedProvider {
  provider: RunnableProvider;
  adapter: ProviderAdapter;
}

/**
 * Picks the provider that will send the next message.
 *
 * Selection order:
 *   1. enabled + credentials present + not marked unhealthy
 *   2. still has remaining *configured* daily capacity
 *   3. has not exceeded its per-minute rate limit
 *   4. lowest `priority` number wins (ties broken by name for determinism)
 *
 * Providers without a configured daily limit are skipped on purpose: an
 * unknown limit must never be treated as unlimited.
 */
export async function selectProvider(
  env: Env,
  report?: CapacityReport,
): Promise<SelectedProvider | null> {
  const capacity = report ?? (await buildCapacityReport(env));
  const runnable = await runnableProviders(env.DB, env);
  if (runnable.length === 0) {
    return null;
  }

  const capacityBySlug = new Map(capacity.providers.map((p) => [p.slug, p]));

  for (const candidate of runnable) {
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

    return { provider: candidate, adapter: getAdapter(candidate.row.slug)! };
  }

  return null;
}

export interface DispatchOptions {
  requestId?: string;
  /** Set to `false` to skip usage bookkeeping (test sends). */
  recordUsage?: boolean;
  /** Injected transport, used by tests to mock provider APIs. */
  fetchImpl?: typeof fetch;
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
  const selection = await selectProvider(env);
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
    fetchImpl: options.fetchImpl,
    requestId: options.requestId,
    config: provider.row.config ? (JSON.parse(provider.row.config) as Record<string, unknown>) : {},
  });

  const durationMs = Date.now() - started;

  if (options.recordUsage !== false) {
    if (result.ok) {
      await recordProviderSend(env.DB, provider.row.id, 1);
    } else {
      await recordProviderFailure(env.DB, provider.row.id);
    }
  }

  if (!result.ok && result.error?.permanent) {
    // Permanent credential/content problems degrade the provider so the next
    // message is routed elsewhere instead of failing the same way.
    if (result.error.code === 'auth_failed') {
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

  const credentials = resolveCredentials(env, row.slug);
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
