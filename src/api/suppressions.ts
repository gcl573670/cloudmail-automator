import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { isValidEmail, normalizeEmail } from '../lib/email';
import { notFound, validationFailed } from '../lib/errors';
import {
  addSuppression,
  listSuppressions,
  removeSuppression,
  type SuppressionReason,
} from '../compliance/suppression';
import { audit } from '../security/audit';
import { clientIp, getAuth, ok, paginationFrom, query, readJsonBody, requireAuth } from './helpers';

/**
 * Global suppression list (`/api/suppressions`).
 *
 * Suppressions are the platform's hard stop: an address on this list is never
 * emailed again, no matter what a CSV says. Only this module (plus the
 * compliance engine) writes to it.
 */
export const suppressionRoutes = new Hono<AppEnv>();

suppressionRoutes.use('*', requireAuth());

const REASONS: SuppressionReason[] = [
  'unsubscribe',
  'hard_bounce',
  'complaint',
  'manual',
  'spam_report',
];

suppressionRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c);
  const search = query(c, 'search');
  const reasonRaw = query(c, 'reason');
  const reason = REASONS.includes(reasonRaw as SuppressionReason)
    ? (reasonRaw as SuppressionReason)
    : undefined;

  const result = await listSuppressions(c.env.DB, { search, reason, page, pageSize });
  return ok(c, result);
});

const createSchema = z.object({
  email: z.string().min(1, 'Email address is required.'),
  reason: z.enum(['unsubscribe', 'hard_bounce', 'complaint', 'manual', 'spam_report']),
  detail: z.string().max(500).optional(),
});

suppressionRoutes.post('/', async (c) => {
  const body = await readJsonBody(c, createSchema.parse);

  if (!isValidEmail(body.email)) {
    throw validationFailed('The email address is not valid.', { field: 'email' });
  }

  const result = await addSuppression(c.env.DB, {
    email: normalizeEmail(body.email),
    reason: body.reason,
    source: 'manual',
    detail: body.detail ?? null,
  });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'suppression.created',
    targetType: 'suppression',
    targetId: normalizeEmail(body.email),
    metadata: { reason: body.reason, alreadyPresent: !result.created },
    ipAddress: clientIp(c),
  });

  // Idempotent: suppressing an already-suppressed address is a 200, not an error.
  return ok(c, { suppressed: true, created: result.created }, result.created ? 201 : 200);
});

suppressionRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const removed = await removeSuppression(c.env.DB, id);
  if (!removed) {
    throw notFound('Suppression not found.');
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'suppression.removed',
    targetType: 'suppression',
    targetId: id,
    ipAddress: clientIp(c),
  });

  return ok(c, { removed: true });
});
