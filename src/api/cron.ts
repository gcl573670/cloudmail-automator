import { Hono } from 'hono';
import type { AppContext, AppEnv } from '../lib/context';
import { ok } from './helpers';
import { CRON_BUCKETS, enforceCronRateLimit, requireCronAuth, runCronJob } from '../cron/guards';
import { cleanupJob, dispatchJob, processJob, reconcileJob } from '../cron/jobs';
import { audit } from '../security/audit';

/**
 * Cron endpoints for cron-job.org (`/api/cron/*`).
 *
 * Every request must carry `Authorization: Bearer <CRON_SECRET>`. Each job is
 * additionally idempotent (one run per schedule bucket) and rate limited per
 * endpoint, so a duplicated or replayed schedule tick is harmless.
 *
 * A duplicate run answers `200 { duplicate: true }` — retries and double-fired
 * schedules are expected traffic, not errors.
 */
export const cronRoutes = new Hono<AppEnv>();

type Endpoint = 'dispatch' | 'process' | 'reconcile' | 'cleanup';

async function runEndpoint(
  c: AppContext,
  endpoint: Endpoint,
  job: () => Promise<Record<string, unknown>>,
): Promise<Response> {
  await requireCronAuth(c);
  await enforceCronRateLimit(c, endpoint);

  const outcome = await runCronJob(c.env, {
    endpoint,
    bucketMs: CRON_BUCKETS[endpoint],
    triggerSource: 'cron-job.org',
    job,
  });

  if (outcome.duplicate) {
    return ok(c, { runKey: outcome.runKey, duplicate: true });
  }

  await audit(c.env.DB, {
    actorType: 'cron',
    action: `cron.${endpoint}`,
    targetType: 'cron',
    targetId: outcome.runKey,
    metadata: { durationMs: outcome.durationMs },
  });

  return ok(c, {
    runKey: outcome.runKey,
    durationMs: outcome.durationMs,
    ...outcome.result,
  });
}

cronRoutes.post('/dispatch', (c) =>
  runEndpoint(c, 'dispatch', async () => {
    const result = await dispatchJob(c.env);
    return {
      activatedCampaigns: result.activatedCampaigns,
      enqueuedRecipients: result.enqueuedRecipients,
      deferred: result.deferredCampaigns,
      blockedReason: result.blockedReason,
    };
  }),
);

cronRoutes.post('/process', (c) =>
  runEndpoint(c, 'process', async () => {
    const result = await processJob(c.env, { requestId: c.get('requestId') });
    return {
      claimed: result.claimed,
      sent: result.sent,
      failed: result.failed,
      deferred: result.deferred,
      skipped: result.skipped,
      reclaimable: result.reclaimable,
      stoppedReason: result.stoppedReason,
    };
  }),
);

cronRoutes.post('/reconcile', (c) =>
  runEndpoint(c, 'reconcile', async () => {
    const result = await reconcileJob(c.env);
    return {
      webhooksProcessed: result.webhooksProcessed,
      webhooksFailed: result.webhooksFailed,
      webhooksIgnored: result.webhooksIgnored,
      campaignsUpdated: result.campaignsUpdated,
      providersChecked: result.providersChecked,
      stuckLeasesReclaimed: result.stuckLeasesReclaimed,
    };
  }),
);

cronRoutes.post('/cleanup', (c) =>
  runEndpoint(c, 'cleanup', async () => {
    const result = await cleanupJob(c.env);
    return { ...result };
  }),
);
