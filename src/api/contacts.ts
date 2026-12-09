import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { conflict, notFound, payloadTooLarge, validationFailed } from '../lib/errors';
import { audit } from '../security/audit';
import { serializeCsv } from '../contacts/csv';
import { fetchContactsForExport, importContacts } from '../contacts/import';
import {
  createContact,
  deleteContact,
  getContactRow,
  getContactView,
  listContacts,
  updateContact,
  type ContactStatus,
} from '../contacts/repository';
import {
  addSuppression,
  getSuppression,
  removeSuppressionByEmail,
} from '../compliance/suppression';
import { isValidEmail } from '../lib/email';
import {
  clientIp,
  getAuth,
  ok,
  paginationFrom,
  query,
  readJsonBody,
  requireAuth,
  userAgent,
} from './helpers';

/**
 * Contacts (`/api/contacts`).
 *
 * Consent rules enforced here (never relaxed):
 *   * a contact is created `pending` unless consent is documented
 *   * re-subscribing requires `consent: { source, confirmed: true }`
 *   * suppressed addresses cannot be added, imported or reactivated
 *   * deleting a contact keeps its suppression so re-import stays blocked
 */
export const contactRoutes = new Hono<AppEnv>();

contactRoutes.use('*', requireAuth());

const CONSENT_STATUSES = [
  'pending',
  'subscribed',
  'unsubscribed',
  'bounced',
  'complained',
] as const;

const consentSchema = z.object({
  source: z.string().min(1, 'A consent source is required.').max(200),
  confirmed: z.boolean().default(false),
});

// ---------------------------------------------------------------------------
// List & export (static paths first)
// ---------------------------------------------------------------------------

contactRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c);
  const status = query(c, 'status');
  if (status && !CONSENT_STATUSES.includes(status as ContactStatus)) {
    throw validationFailed('Unknown contact status filter.', { field: 'status' });
  }

  const sort = query(c, 'sort');
  if (sort && !['created_at', 'email', 'status'].includes(sort)) {
    throw validationFailed('Unknown sort column.', { field: 'sort' });
  }
  const order = query(c, 'order');
  if (order && !['asc', 'desc'].includes(order)) {
    throw validationFailed('Unknown sort order.', { field: 'order' });
  }

  const result = await listContacts(c.env.DB, {
    search: query(c, 'search'),
    status: status as ContactStatus | undefined,
    listId: query(c, 'listId'),
    tag: query(c, 'tag'),
    sort: sort as 'created_at' | 'email' | 'status' | undefined,
    order: order as 'asc' | 'desc' | undefined,
    page,
    pageSize,
  });
  return ok(c, result);
});

contactRoutes.get('/export', async (c) => {
  const status = query(c, 'status');
  if (status && !CONSENT_STATUSES.includes(status as ContactStatus)) {
    throw validationFailed('Unknown contact status filter.', { field: 'status' });
  }

  const rows = await fetchContactsForExport(c.env.DB, {
    listId: query(c, 'listId') ?? null,
    status: status as ContactStatus | undefined,
  });

  const headers = [
    'email',
    'first_name',
    'last_name',
    'company',
    'status',
    'tags',
    'source',
    'consent_at',
    'created_at',
    'suppression_reason',
  ];
  const body = serializeCsv(
    headers,
    rows.map((r) => [
      r.email,
      r.first_name,
      r.last_name,
      r.company,
      r.status,
      r.tags,
      r.source,
      r.consent_at,
      r.created_at,
      r.suppression_reason,
    ]),
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.exported',
    targetType: 'contact',
    metadata: { rows: rows.length },
    ipAddress: clientIp(c),
  });

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="contacts-${new Date().toISOString().slice(0, 10)}.csv"`,
      'cache-control': 'no-store',
    },
  });
});

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const importSchema = z.object({
  listId: z.string().min(1).nullable().optional(),
  csv: z.string().min(1, 'CSV content is required.'),
  columnMap: z.record(z.string(), z.string()).optional(),
  consent: consentSchema,
  updateExisting: z.boolean().optional(),
  /** Chunked imports: rows already processed in previous calls. */
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(5000).optional(),
});

contactRoutes.post('/import', async (c) => {
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).length > 6 * 1024 * 1024) {
    throw payloadTooLarge('Import payload exceeds 6 MB.');
  }

  const body = await readJsonBody(c, importSchema.parse);

  if (body.listId) {
    const list = await c.env.DB.prepare('SELECT id FROM email_lists WHERE id = ?')
      .bind(body.listId)
      .first();
    if (!list) {
      throw validationFailed('The selected list no longer exists.', { field: 'listId' });
    }
  }

  try {
    const result = await importContacts(c.env.DB, {
      csv: body.csv,
      listId: body.listId ?? null,
      columnMap: body.columnMap,
      consent: {
        source: body.consent.source,
        confirmed: body.consent.confirmed,
        ipAddress: clientIp(c),
        userAgent: userAgent(c),
      },
      updateExisting: body.updateExisting,
      offset: body.offset,
      limit: body.limit,
    });

    await audit(c.env.DB, {
      actorUserId: getAuth(c).user.id,
      actorType: 'user',
      action: 'contact.imported',
      targetType: 'list',
      targetId: body.listId ?? null,
      metadata: {
        imported: result.imported,
        updated: result.updated,
        duplicates: result.duplicates,
        suppressed: result.suppressed,
        invalid: result.invalid,
        remaining: result.remaining,
        consentConfirmed: body.consent.confirmed,
      },
      ipAddress: clientIp(c),
    });

    return ok(c, result, 201);
  } catch (err) {
    if (err instanceof Error && err.message.includes('5 MB')) {
      throw payloadTooLarge(err.message);
    }
    if (err instanceof Error && err.message.includes('email column')) {
      throw validationFailed(err.message, { field: 'columnMap' });
    }
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Create / read / update / delete
// ---------------------------------------------------------------------------

const createSchema = z.object({
  email: z.string().min(1, 'Email address is required.'),
  firstName: z.string().max(200).nullish(),
  lastName: z.string().max(200).nullish(),
  company: z.string().max(200).nullish(),
  tags: z.array(z.string().max(80)).max(25).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  listIds: z.array(z.string()).max(50).optional(),
  consent: consentSchema,
  source: z.string().max(200).optional(),
});

contactRoutes.post('/', async (c) => {
  const body = await readJsonBody(c, createSchema.parse);

  if (!isValidEmail(body.email)) {
    throw validationFailed('The email address is not valid.', { field: 'email' });
  }

  const result = await createContact(c.env.DB, {
    email: body.email,
    firstName: body.firstName ?? null,
    lastName: body.lastName ?? null,
    company: body.company ?? null,
    tags: body.tags,
    customFields: body.customFields,
    source: body.source ?? 'manual',
    listIds: body.listIds,
    consent: {
      source: body.consent.source,
      confirmed: body.consent.confirmed,
      ipAddress: clientIp(c),
      userAgent: userAgent(c),
    },
  });

  if (!result.created) {
    throw conflict('That email address already exists in your contacts.', {
      contactId: result.contact.id,
    });
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.created',
    targetType: 'contact',
    targetId: result.contact.id,
    metadata: { status: result.contact.status, consentConfirmed: body.consent.confirmed },
    ipAddress: clientIp(c),
  });

  return ok(c, { contact: result.contact }, 201);
});

contactRoutes.get('/:id', async (c) => {
  const view = await getContactView(c.env.DB, c.req.param('id'));
  if (!view) {
    throw notFound('Contact not found.');
  }
  return ok(c, { contact: view });
});

const updateSchema = z.object({
  firstName: z.string().max(200).nullish(),
  lastName: z.string().max(200).nullish(),
  company: z.string().max(200).nullish(),
  tags: z.array(z.string().max(80)).max(25).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(CONSENT_STATUSES).optional(),
  consent: consentSchema.optional(),
});

contactRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, updateSchema.parse);

  const existing = await getContactRow(c.env.DB, id);
  if (!existing) {
    throw notFound('Contact not found.');
  }

  const view = await updateContact(c.env.DB, id, {
    firstName: body.firstName === undefined ? undefined : body.firstName,
    lastName: body.lastName === undefined ? undefined : body.lastName,
    company: body.company === undefined ? undefined : body.company,
    tags: body.tags,
    customFields: body.customFields,
    status: body.status,
    consent: body.consent
      ? {
          source: body.consent.source,
          confirmed: body.consent.confirmed,
          ipAddress: clientIp(c),
          userAgent: userAgent(c),
        }
      : undefined,
  });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.updated',
    targetType: 'contact',
    targetId: id,
    metadata: { status: view.status, changed: Object.keys(body) },
    ipAddress: clientIp(c),
  });

  return ok(c, { contact: view });
});

contactRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const removed = await deleteContact(c.env.DB, id);
  if (!removed) {
    throw notFound('Contact not found.');
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.deleted',
    targetType: 'contact',
    targetId: id,
    ipAddress: clientIp(c),
  });

  // Suppression rows are intentionally kept — see `deleteContact`.
  return ok(c, { deleted: true, suppressionKept: true });
});

// ---------------------------------------------------------------------------
// Manual suppression / admin override
// ---------------------------------------------------------------------------

const suppressSchema = z.object({
  reason: z
    .enum(['unsubscribe', 'hard_bounce', 'complaint', 'manual', 'spam_report'])
    .default('manual'),
  detail: z.string().max(500).optional(),
});

contactRoutes.post('/:id/suppress', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, suppressSchema.parse, { required: false });

  const row = await getContactRow(c.env.DB, id);
  if (!row) {
    throw notFound('Contact not found.');
  }

  await addSuppression(c.env.DB, {
    email: row.email,
    reason: body.reason,
    contactId: id,
    source: 'manual',
    detail: body.detail ?? 'suppressed from the dashboard',
  });

  // Any queued work for this address stops immediately.
  await c.env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'skipped', skip_reason = 'suppressed',
        updated_at = ?
      WHERE contact_id = ? AND status IN ('pending', 'sending')`,
  )
    .bind(new Date().toISOString(), id)
    .run();

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.suppressed',
    targetType: 'contact',
    targetId: id,
    metadata: { reason: body.reason },
    ipAddress: clientIp(c),
  });

  const view = await getContactView(c.env.DB, id);
  return ok(c, { contact: view });
});

contactRoutes.delete('/:id/suppression', async (c) => {
  const id = c.req.param('id');
  const row = await getContactRow(c.env.DB, id);
  if (!row) {
    throw notFound('Contact not found.');
  }

  const existing = await getSuppression(c.env.DB, row.email);
  if (!existing) {
    throw notFound('This address is not suppressed.');
  }

  // Hard compliance reasons require an explicit, audited admin decision —
  // unsubscribes and complaints are never cleared silently.
  if (existing.reason === 'unsubscribe' || existing.reason === 'complaint') {
    throw conflict(
      'This address was unsubscribed or complained about and cannot be reactivated from here.',
      { reason: existing.reason },
    );
  }

  await removeSuppressionByEmail(c.env.DB, row.email);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'contact.suppression_removed',
    targetType: 'contact',
    targetId: id,
    metadata: { previousReason: existing.reason },
    ipAddress: clientIp(c),
  });

  const view = await getContactView(c.env.DB, id);
  return ok(c, { contact: view, suppressionRemoved: true });
});
