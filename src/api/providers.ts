import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { conflict, notFound } from '../lib/errors';
import { audit } from '../security/audit';
import { getSettings } from '../database/settings';
import { buildCapacityReport } from '../email/capacity';
import { runProviderHealthCheck } from '../email/dispatcher';
import {
  getProviderRow,
  getProviderView,
  listProviders,
  updateProvider,
} from '../email/providerRepo';
import { clientIp, getAuth, ok, readJsonBody, requireAuth } from './helpers';

/**
 * Provider configuration (`/api/providers`).
 *
 * Credentials are Worker secrets and never leave the server: responses expose
 * only `secretRef` (the secret's name) and `hasCredential` (present or not).
 */
export const providerRoutes = new Hono<AppEnv>();

providerRoutes.use('*', requireAuth());

providerRoutes.get('/', async (c) => {
  const providers = await listProviders(c.env.DB, c.env);
  return ok(c, { items: providers });
});

/**
 * Capacity report — reports verified capacity and the shortfall instead of
 * promising the configured target.
 */
providerRoutes.get('/capacity', async (c) => {
  const settings = await getSettings(c.env.DB);
  const report = await buildCapacityReport(c.env, settings);
  return ok(c, report);
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  dailyLimit: z.number().int().min(0).max(1_000_000).nullable().optional(),
  monthlyLimit: z.number().int().min(0).max(100_000_000).nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10_000).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

providerRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, patchSchema.parse);

  const existing = await getProviderRow(c.env.DB, id);
  if (!existing) {
    throw notFound('Provider not found.');
  }

  // Lower priority number = preferred. Two enabled providers may not share a
  // priority, otherwise routing order would be ambiguous.
  if (body.priority !== undefined && body.priority !== existing.priority) {
    const clash = await c.env.DB.prepare(`SELECT id FROM providers WHERE priority = ? AND id <> ?`)
      .bind(body.priority, id)
      .first();
    if (clash) {
      throw conflict('Another provider already uses that priority.', { field: 'priority' });
    }
  }

  const row = await updateProvider(c.env.DB, id, body);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.updated',
    targetType: 'provider',
    targetId: id,
    metadata: { slug: row.slug, changed: Object.keys(body) },
    ipAddress: clientIp(c),
  });

  const view = await getProviderView(c.env.DB, c.env, id);
  return ok(c, { provider: view });
});

providerRoutes.post('/:id/health', async (c) => {
  const id = c.req.param('id');
  const existing = await getProviderRow(c.env.DB, id);
  if (!existing) {
    throw notFound('Provider not found.');
  }

  const health = await runProviderHealthCheck(c.env, id);
  if (!health) {
    throw notFound('Provider not found.');
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.health_checked',
    targetType: 'provider',
    targetId: id,
    metadata: { slug: existing.slug, status: health.status },
    ipAddress: clientIp(c),
  });

  return ok(c, { healthStatus: health.status, detail: health.detail });
});

providerRoutes.get('/:id', async (c) => {
  const view = await getProviderView(c.env.DB, c.env, c.req.param('id'));
  if (!view) {
    throw notFound('Provider not found.');
  }
  return ok(c, { provider: view });
});
