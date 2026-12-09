import { Hono } from 'hono';
import type { AppEnv } from './lib/context';
import { AppError, isAppError } from './lib/errors';
import { apiRoutes } from './api';
import { publicUnsubscribeRoutes } from './api/unsubscribe';
import { assetFallback } from './assets';

/**
 * CloudMail Automator — Worker entry point.
 *
 * The Worker serves:
 *   - /api/*           JSON API consumed by the React dashboard and cron-job.org
 *   - /api/cron/*      authenticated scheduled endpoints (cron-job.org)
 *   - /api/webhooks/*  provider delivery-event webhooks
 *   - /u/*             public unsubscribe / preference pages (signed tokens)
 *   - /*               the built dashboard (static assets)
 */
const app = new Hono<AppEnv>();

app.use('/api/*', async (c, next) => {
  const requestId = c.req.header('x-request-id') ?? crypto.randomUUID();
  c.set('requestId', requestId);
  c.header('x-request-id', requestId);
  await next();
});

app.route('/api', apiRoutes);

// Public, token-verified unsubscribe page (no session required).
app.route('/u', publicUnsubscribeRoutes);

// Anything that is not an API route falls through to the built dashboard.
app.notFound((c) => assetFallback(c));

app.onError((err, c) => {
  if (isAppError(err)) {
    if (err.status >= 500) {
      console.error('app_error', err.code, err.message);
    }
    return c.json(
      {
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          ...(err.details === undefined ? {} : { details: err.details }),
        },
      },
      err.status as 400,
    );
  }

  console.error('unhandled_error', err);
  const internal = new AppError('internal_error', 'An unexpected error occurred.', 500);
  return c.json({ ok: false, error: { code: internal.code, message: internal.message } }, 500);
});

export default app;
