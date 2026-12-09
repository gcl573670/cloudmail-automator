import { Hono } from 'hono';
import type { AppEnv } from '../lib/context';
import { listAudit } from '../security/audit';
import { ok, paginationFrom, query, requireAuth } from './helpers';

/**
 * Audit trail viewer (`GET /api/audit`).
 *
 * The log is append-only: entries are written by `audit()` across the whole
 * application and can never be edited or deleted through the API.
 */
export const auditRoutes = new Hono<AppEnv>();

auditRoutes.use('*', requireAuth());

auditRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c);
  const action = query(c, 'action');
  const result = await listAudit(c.env.DB, { action, page, pageSize });
  return ok(c, result);
});
