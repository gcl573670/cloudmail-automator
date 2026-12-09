import type { Env } from '../env';
import { all, first, run } from '../database/db';
import { nowIso, todayIso } from '../lib/ids';
import { getSettings } from '../database/settings';
import { purgeExpiredSessions } from '../security/session';
import { purgeExpiredRateLimits } from '../security/rateLimit';
import { purgeExpiredOAuthStates } from '../microsoft/tokens';
import {
  activateCampaign,
  processQueue,
  finaliseCampaignIfComplete,
  type ProcessResult,
} from '../campaigns/engine';
import { refreshCampaignCounters } from '../campaigns/repository';
import { processPendingWebhooks } from '../compliance/webhooks';
import { runProviderHealthCheck } from '../email/dispatcher';
import { listProviderRows, setProviderHealth } from '../email/providerRepo';
import { checkSendAllowed } from '../email/capacity';

/**
 * The four scheduled jobs driven by cron-job.org.
 * Each job is pure with respect to HTTP: it only touches D1/KV/R2 and
 * outbound provider APIs, so it can be invoked from any authenticated caller.
 */

export interface DispatchJobResult {
  activatedCampaigns: number;
  enqueuedRecipients: number;
  deferredCampaigns: number;
  blockedReason: string | null;
}

/**
 * Promotes due `scheduled` campaigns to `queued` and materialises their
 * recipient queues. Also completes campaigns that were queued but never
 * finalised (crash recovery).
 */
export async function dispatchJob(env: Env): Promise<DispatchJobResult> {
  const now = nowIso();
  const result: DispatchJobResult = {
    activatedCampaigns: 0,
    enqueuedRecipients: 0,
    deferredCampaigns: 0,
    blockedReason: null,
  };

  const due = await all<{ id: string }>(
    env.DB,
    `SELECT id FROM campaigns
      WHERE status = 'scheduled'
        AND scheduled_at IS NOT NULL
        AND scheduled_at <= ?
      ORDER BY scheduled_at ASC
      LIMIT 25`,
    [now],
  );

  if (due.length === 0) {
    return result;
  }

  const gate = await checkSendAllowed(env);
  if (!gate.allowed) {
    // Nothing is activated while sending is blocked; the campaigns stay
    // scheduled and are picked up on the next tick after the block clears.
    result.blockedReason = gate.reason;
    result.deferredCampaigns = due.length;
    return result;
  }

  for (const campaign of due) {
    try {
      const activation = await activateCampaign(env, campaign.id, { userId: null });
      result.activatedCampaigns += 1;
      result.enqueuedRecipients += activation.enqueued;
    } catch (err) {
      console.error('dispatch_activation_failed', campaign.id, err);
      const message = err instanceof Error ? err.message : String(err);
      await run(
        env.DB,
        `UPDATE campaigns SET status = 'failed', error_message = ?, updated_at = ?
          WHERE id = ? AND status = 'scheduled'`,
        [message.slice(0, 500), nowIso(), campaign.id],
      );
    }
  }

  return result;
}

export interface ProcessJobResult extends ProcessResult {
  reclaimable: number;
}

/** Claims and delivers one batch of queued recipients. */
export async function processJob(
  env: Env,
  options: { limit?: number; requestId?: string; fetchImpl?: typeof fetch } = {},
): Promise<ProcessJobResult> {
  const { reclaimExpiredLeases } = await import('../campaigns/engine');
  const reclaimed = await reclaimExpiredLeases(env);

  const processed = await processQueue(env, {
    limit: options.limit,
    requestId: options.requestId,
    fetchImpl: options.fetchImpl,
  });

  return { ...processed, reclaimable: reclaimed };
}

export interface ReconcileJobResult {
  webhooksProcessed: number;
  webhooksFailed: number;
  webhooksIgnored: number;
  campaignsUpdated: number;
  providersChecked: number;
  stuckLeasesReclaimed: number;
}

/**
 * Applies stored delivery events, re-checks provider health for stale rows,
 * and finalises any campaign whose queue has drained.
 */
export async function reconcileJob(
  env: Env,
  options: { fetchImpl?: typeof fetch; healthCheck?: boolean } = {},
): Promise<ReconcileJobResult> {
  const webhooks = await processPendingWebhooks(env, 50);

  const { reclaimExpiredLeases } = await import('../campaigns/engine');
  const reclaimed = await reclaimExpiredLeases(env);

  // Finalise campaigns with a drained queue.
  const active = await all<{ id: string }>(
    env.DB,
    `SELECT id FROM campaigns WHERE status IN ('queued', 'processing') LIMIT 25`,
  );
  let campaignsUpdated = 0;
  for (const campaign of active) {
    const finalised = await finaliseCampaignIfComplete(env, campaign.id);
    if (finalised) campaignsUpdated += 1;
    else await refreshCampaignCounters(env.DB, campaign.id);
  }

  // Provider health: only enabled providers, and only when the last check is
  // older than the reconcile window (keeps subrequest usage predictable).
  let providersChecked = 0;
  if (options.healthCheck !== false) {
    const staleBefore = new Date(Date.now() - 15 * 60_000).toISOString();
    const providers = await listProviderRows(env.DB);
    for (const provider of providers) {
      if (provider.enabled !== 1) continue;
      if (provider.last_health_at && provider.last_health_at > staleBefore) continue;
      try {
        await runProviderHealthCheck(env, provider.id, options.fetchImpl);
        providersChecked += 1;
      } catch (err) {
        console.error('health_check_failed', provider.slug, err);
        await setProviderHealth(env.DB, provider.id, 'unknown', 'Health check threw.');
      }
    }
  }

  return {
    webhooksProcessed: webhooks.processed,
    webhooksFailed: webhooks.failed,
    webhooksIgnored: webhooks.ignored,
    campaignsUpdated,
    providersChecked,
    stuckLeasesReclaimed: reclaimed,
  };
}

export interface CleanupJobResult {
  sessions: number;
  rateLimits: number;
  cronExecutions: number;
  webhookEvents: number;
  deliveryLogs: number;
  staleRuns: number;
  /** Expired single-use Microsoft OAuth state values. */
  oauthStates: number;
}

/** Daily housekeeping. Never deletes data that compliance requires. */
export async function cleanupJob(env: Env): Promise<CleanupJobResult> {
  const now = nowIso();

  const sessions = await purgeExpiredSessions(env);
  const rateLimits = await purgeExpiredRateLimits(env.DB);
  const oauthStates = await purgeExpiredOAuthStates(env);

  // Cron rows older than 14 days.
  const cronCutoff = new Date(Date.now() - 14 * 24 * 60 * 60_000).toISOString();
  const cronRes = await run(env.DB, `DELETE FROM cron_executions WHERE started_at < ?`, [
    cronCutoff,
  ]);

  // Processed webhook events older than 7 days (raw payloads are bulky).
  const webhookCutoff = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
  const webhookRes = await run(
    env.DB,
    `DELETE FROM webhook_events WHERE status <> 'received' AND received_at < ?`,
    [webhookCutoff],
  );

  // Delivery logs follow the configured retention window.
  const settings = await getSettings(env.DB);
  const retentionDays = Math.max(7, settings.deliveryLogRetentionDays);
  const logCutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60_000).toISOString();
  const logRes = await run(env.DB, `DELETE FROM delivery_logs WHERE created_at < ?`, [logCutoff]);

  // Rows stuck in `running` because a Worker was terminated mid-invocation.
  const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const staleRes = await run(
    env.DB,
    `UPDATE cron_executions SET status = 'failed', error = 'invocation abandoned (worker terminated)',
        finished_at = ?
      WHERE status = 'running' AND started_at < ?`,
    [now, staleCutoff],
  );

  return {
    sessions,
    rateLimits,
    oauthStates,
    cronExecutions: cronRes.meta?.changes ?? 0,
    webhookEvents: webhookRes.meta?.changes ?? 0,
    deliveryLogs: logRes.meta?.changes ?? 0,
    staleRuns: staleRes.meta?.changes ?? 0,
  };
}

/**
 * Daily usage report produced by the reconcile cron (last hour of the UTC day
 * is enough because counters are incremental).
 */
export async function dailyUsageSnapshot(env: Env): Promise<{
  day: string;
  sent: number;
  providers: Array<{ slug: string; sent: number }>;
}> {
  const day = todayIso();
  const rows = await all<{ slug: string; sent: number }>(
    env.DB,
    `SELECT p.slug, COALESCE(SUM(pu.sent_count), 0) AS sent
       FROM providers p
       LEFT JOIN provider_usage pu ON pu.provider_id = p.id AND pu.usage_day = ?
      GROUP BY p.slug
      ORDER BY sent DESC`,
    [day],
  );

  const total = await first<{ n: number }>(
    env.DB,
    `SELECT COALESCE(SUM(sent_count), 0) AS n FROM provider_usage WHERE usage_day = ?`,
    [day],
  );

  return { day, sent: total?.n ?? 0, providers: rows };
}
