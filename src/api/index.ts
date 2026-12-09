import { Hono } from 'hono';
import type { AppEnv } from '../lib/context';
import { enforceRateLimit, RATE_LIMITS } from '../security/rateLimit';
import { clientIp } from './helpers';
import { authRoutes } from './auth';
import { dashboardRoutes } from './dashboard';
import { contactRoutes } from './contacts';
import { suppressionRoutes } from './suppressions';
import { listRoutes } from './lists';
import { templateRoutes } from './templates';
import { campaignRoutes } from './campaigns';
import { providerRoutes } from './providers';
import { settingsRoutes } from './settings';
import { auditRoutes } from './audit';
import { cronRoutes } from './cron';
import { webhookRoutes } from './webhooks';
import { unsubscribeRoutes } from './unsubscribe';
import { assetRoutes } from './assets';

/**
 * API router — every feature module registers its own sub-router here.
 * All paths below are relative to `/api` (mounted by `src/index.ts`).
 *
 *   /health          public liveness probe
 *   /setup, /auth    setup + authentication (public / session)
 *   /dashboard       overview statistics
 *   /contacts        contacts, import/export, suppression overrides
 *   /suppressions    global suppression list
 *   /lists           audience lists and membership
 *   /templates       email templates
 *   /campaigns       campaigns, scheduling and lifecycle
 *   /providers       provider configuration + capacity
 *   /settings        platform settings and safety switches
 *   /audit           audit log
 *   /cron            cron-job.org endpoints (bearer auth)
 *   /webhooks        provider delivery callbacks
 *   /unsubscribe     public unsubscribe API
 *   /assets          R2 asset upload/read/delete
 */
export const apiRoutes = new Hono<AppEnv>();

/**
 * Safety-net rate limit for every state-changing API request.
 *
 * Endpoints with their own dedicated limiter (setup, login, cron, webhooks,
 * public unsubscribe) are excluded so their budgets stay independent. The
 * dashboard never sends more than a handful of writes per minute per user, so
 * 60/min is generous for humans and fatal for scripts.
 */
const OWN_RATE_LIMIT = /^\/api\/(setup|cron|webhooks|unsubscribe)(\/|$)|^\/api\/auth\/login$/;

apiRoutes.use('*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const pathname = new URL(c.req.url).pathname;
    if (!OWN_RATE_LIMIT.test(pathname)) {
      await enforceRateLimit(
        c.env.DB,
        `api:write:${clientIp(c) ?? 'unknown'}`,
        RATE_LIMITS.apiWrite,
        'Too many write requests. Please wait a moment and retry.',
      );
    }
  }
  await next();
});

apiRoutes.get('/health', (c) =>
  c.json({
    ok: true,
    status: 'healthy',
    service: 'cloudmail-automator',
    time: new Date().toISOString(),
  }),
);

apiRoutes.route('/', authRoutes);
apiRoutes.route('/dashboard', dashboardRoutes);
apiRoutes.route('/contacts', contactRoutes);
apiRoutes.route('/suppressions', suppressionRoutes);
apiRoutes.route('/lists', listRoutes);
apiRoutes.route('/templates', templateRoutes);
apiRoutes.route('/campaigns', campaignRoutes);
apiRoutes.route('/providers', providerRoutes);
apiRoutes.route('/settings', settingsRoutes);
apiRoutes.route('/audit', auditRoutes);
apiRoutes.route('/cron', cronRoutes);
apiRoutes.route('/webhooks', webhookRoutes);
apiRoutes.route('/unsubscribe', unsubscribeRoutes);
apiRoutes.route('/assets', assetRoutes);
