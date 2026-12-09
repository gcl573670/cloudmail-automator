import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { all, count, first, run, type SqlParam } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { conflict, notFound, validationFailed } from '../lib/errors';
import { audit } from '../security/audit';
import { suppressedEmails } from '../compliance/suppression';
import { clientIp, getAuth, ok, paginationFrom, query, readJsonBody, requireAuth } from './helpers';

/**
 * Email lists (`/api/lists`).
 *
 * Lists are pure audience groupings: a contact can be a member of many, and
 * deleting a list removes memberships only — contact records are never
 * destroyed by a list deletion.
 */
export const listRoutes = new Hono<AppEnv>();

listRoutes.use('*', requireAuth());

interface ListRow {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface ListStats {
  total: number;
  subscribed: number;
  pending: number;
  unsubscribed: number;
  suppressed: number;
}

async function statsForList(db: D1Database, listId: string): Promise<ListStats> {
  const rows = await all<{ email: string; status: string }>(
    db,
    `SELECT c.email, c.status
       FROM contacts c
       JOIN list_members lm ON lm.contact_id = c.id
      WHERE lm.list_id = ?`,
    [listId],
  );
  const suppressions = await suppressedEmails(
    db,
    rows.map((r) => r.email),
  );

  const stats: ListStats = {
    total: rows.length,
    subscribed: 0,
    pending: 0,
    unsubscribed: 0,
    suppressed: 0,
  };
  for (const row of rows) {
    if (row.status === 'subscribed') stats.subscribed += 1;
    else if (row.status === 'pending') stats.pending += 1;
    else if (row.status === 'unsubscribed') stats.unsubscribed += 1;
    // `bounced` / `complained` have no bucket in the public stats shape; they
    // are still part of `total` and are blocked by the suppression list.
  }
  // A suppressed address is counted separately even if its status still says
  // `subscribed`, because suppression wins at send time.
  stats.suppressed = rows.filter(
    (r) => suppressions.has(r.email.toLowerCase()) && r.status !== 'unsubscribed',
  ).length;
  return stats;
}

function toListView(row: ListRow, stats: ListStats) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    stats,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

listRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c, { page: 1, pageSize: 50 });
  const search = query(c, 'search');

  const where = search ? `WHERE name LIKE ?` : '';
  const params: SqlParam[] = search ? [`%${search}%`] : [];

  const total = await count(c.env.DB, `SELECT count(*) AS n FROM email_lists ${where}`, params);
  const rows = await all<ListRow>(
    c.env.DB,
    `SELECT * FROM email_lists ${where} ORDER BY name ASC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  const items = [];
  for (const row of rows) {
    items.push(toListView(row, await statsForList(c.env.DB, row.id)));
  }
  return ok(c, { items, total, page, pageSize });
});

const createListSchema = z.object({
  name: z.string().trim().min(1, 'List name is required.').max(120),
  description: z.string().max(1000).nullish(),
});

listRoutes.post('/', async (c) => {
  const body = await readJsonBody(c, createListSchema.parse);

  const existing = await first<{ id: string }>(
    c.env.DB,
    `SELECT id FROM email_lists WHERE lower(name) = lower(?)`,
    [body.name],
  );
  if (existing) {
    throw conflict('A list with this name already exists.', { field: 'name' });
  }

  const id = newId();
  const now = nowIso();
  await run(
    c.env.DB,
    `INSERT INTO email_lists (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    [id, body.name, body.description ?? null, now, now],
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'list.created',
    targetType: 'list',
    targetId: id,
    metadata: { name: body.name },
    ipAddress: clientIp(c),
  });

  const row = await first<ListRow>(c.env.DB, `SELECT * FROM email_lists WHERE id = ?`, [id]);
  return ok(
    c,
    {
      list: toListView(row!, {
        total: 0,
        subscribed: 0,
        pending: 0,
        unsubscribed: 0,
        suppressed: 0,
      }),
    },
    201,
  );
});

listRoutes.get('/:id', async (c) => {
  const row = await first<ListRow>(c.env.DB, `SELECT * FROM email_lists WHERE id = ?`, [
    c.req.param('id'),
  ]);
  if (!row) {
    throw notFound('List not found.');
  }
  return ok(c, { list: toListView(row, await statsForList(c.env.DB, row.id)) });
});

const patchListSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).nullish(),
});

listRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, patchListSchema.parse);

  const existing = await first<ListRow>(c.env.DB, `SELECT * FROM email_lists WHERE id = ?`, [id]);
  if (!existing) {
    throw notFound('List not found.');
  }

  if (body.name && body.name.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = await first<{ id: string }>(
      c.env.DB,
      `SELECT id FROM email_lists WHERE lower(name) = lower(?) AND id <> ?`,
      [body.name, id],
    );
    if (clash) {
      throw conflict('A list with this name already exists.', { field: 'name' });
    }
  }

  const name = body.name ?? existing.name;
  const description =
    body.description === undefined ? existing.description : (body.description ?? null);

  await run(
    c.env.DB,
    `UPDATE email_lists SET name = ?, description = ?, updated_at = ? WHERE id = ?`,
    [name, description, nowIso(), id],
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'list.updated',
    targetType: 'list',
    targetId: id,
    metadata: { name },
    ipAddress: clientIp(c),
  });

  const row = await first<ListRow>(c.env.DB, `SELECT * FROM email_lists WHERE id = ?`, [id]);
  return ok(c, { list: toListView(row!, await statsForList(c.env.DB, id)) });
});

listRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await first<ListRow>(c.env.DB, `SELECT * FROM email_lists WHERE id = ?`, [id]);
  if (!existing) {
    throw notFound('List not found.');
  }

  // Memberships are removed by the ON DELETE CASCADE foreign key; contacts,
  // consents and suppressions are untouched.
  await run(c.env.DB, `DELETE FROM email_lists WHERE id = ?`, [id]);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'list.deleted',
    targetType: 'list',
    targetId: id,
    metadata: { name: existing.name },
    ipAddress: clientIp(c),
  });

  return ok(c, { deleted: true });
});

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

listRoutes.get('/:id/members', async (c) => {
  const listId = c.req.param('id');
  const list = await first(c.env.DB, `SELECT id FROM email_lists WHERE id = ?`, [listId]);
  if (!list) {
    throw notFound('List not found.');
  }

  const { page, pageSize } = paginationFrom(c);
  const search = query(c, 'search');
  const status = query(c, 'status');
  if (
    status &&
    !['pending', 'subscribed', 'unsubscribed', 'bounced', 'complained'].includes(status)
  ) {
    throw validationFailed('Unknown contact status filter.', { field: 'status' });
  }

  const where: string[] = ['lm.list_id = ?'];
  const params: SqlParam[] = [listId];
  if (search) {
    where.push('(c.email LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  if (status) {
    where.push('c.status = ?');
    params.push(status);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const total = await count(
    c.env.DB,
    `SELECT count(*) AS n FROM contacts c
       JOIN list_members lm ON lm.contact_id = c.id
      ${whereSql}`,
    params,
  );

  const rows = await all<{
    id: string;
    email: string;
    first_name: string | null;
    last_name: string | null;
    company: string | null;
    status: string;
    added_at: string;
    created_at: string;
  }>(
    c.env.DB,
    `SELECT c.id, c.email, c.first_name, c.last_name, c.company, c.status,
            lm.added_at, c.created_at
       FROM contacts c
       JOIN list_members lm ON lm.contact_id = c.id
      ${whereSql}
      ORDER BY c.email ASC
      LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  const suppressions = await suppressedEmails(
    c.env.DB,
    rows.map((r) => r.email),
  );

  const items = rows.map((row) => ({
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    company: row.company,
    status: row.status,
    suppressed: suppressions.has(row.email.toLowerCase()),
    addedAt: row.added_at,
    createdAt: row.created_at,
  }));

  return ok(c, { items, total, page, pageSize });
});

const membersSchema = z.object({
  contactIds: z.array(z.string().min(1)).min(1, 'Select at least one contact.').max(500),
});

listRoutes.post('/:id/members', async (c) => {
  const listId = c.req.param('id');
  const body = await readJsonBody(c, membersSchema.parse);

  const list = await first(c.env.DB, `SELECT id FROM email_lists WHERE id = ?`, [listId]);
  if (!list) {
    throw notFound('List not found.');
  }

  let added = 0;
  let alreadyMember = 0;
  let skippedSuppressed = 0;
  const now = nowIso();

  for (const contactId of body.contactIds) {
    const contact = await first<{ id: string; email: string; normalized_email: string }>(
      c.env.DB,
      `SELECT id, email, normalized_email FROM contacts WHERE id = ?`,
      [contactId],
    );
    if (!contact) {
      continue; // unknown ids are silently ignored
    }

    const sup = await first<{ id: string }>(
      c.env.DB,
      `SELECT id FROM suppressions WHERE email = ?`,
      [contact.normalized_email],
    );
    if (sup) {
      skippedSuppressed += 1;
      continue;
    }

    const res = await run(
      c.env.DB,
      `INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at, added_by) VALUES (?, ?, ?, ?)`,
      [listId, contactId, now, getAuth(c).user.id],
    );
    if ((res.meta?.changes ?? 0) > 0) added += 1;
    else alreadyMember += 1;
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'list.members_added',
    targetType: 'list',
    targetId: listId,
    metadata: { added, alreadyMember, skippedSuppressed },
    ipAddress: clientIp(c),
  });

  return ok(c, { added, alreadyMember, skippedSuppressed });
});

listRoutes.delete('/:id/members/:contactId', async (c) => {
  const listId = c.req.param('id');
  const contactId = c.req.param('contactId');

  const list = await first(c.env.DB, `SELECT id FROM email_lists WHERE id = ?`, [listId]);
  if (!list) {
    throw notFound('List not found.');
  }

  const res = await run(c.env.DB, `DELETE FROM list_members WHERE list_id = ? AND contact_id = ?`, [
    listId,
    contactId,
  ]);
  if ((res.meta?.changes ?? 0) === 0) {
    throw notFound('That contact is not a member of this list.');
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'list.member_removed',
    targetType: 'list',
    targetId: listId,
    metadata: { contactId },
    ipAddress: clientIp(c),
  });

  return ok(c, { removed: true });
});
