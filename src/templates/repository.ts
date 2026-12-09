import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { conflict, notFound, validationFailed } from '../lib/errors';
import { sanitizeEmailHtml } from './sanitize';
import { extractVariables } from './renderer';

export interface TemplateRow {
  id: string;
  name: string;
  description: string | null;
  category: string;
  subject: string;
  html: string;
  text: string;
  variables: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface TemplateView {
  id: string;
  name: string;
  description: string | null;
  category: string;
  subject: string;
  html: string;
  text: string;
  variables: string[];
  createdAt: string;
  updatedAt: string;
}

export function toTemplateView(row: TemplateRow): TemplateView {
  let variables: string[] = [];
  try {
    variables = JSON.parse(row.variables) as string[];
  } catch {
    variables = [];
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    subject: row.subject,
    html: row.html,
    text: row.text,
    variables,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertTemplateInput {
  name: string;
  description?: string | null;
  category?: string;
  subject: string;
  html: string;
  text?: string;
}

function assertValid(input: UpsertTemplateInput): void {
  if (!input.name || input.name.trim().length === 0) {
    throw validationFailed('Template name is required.', { field: 'name' });
  }
  if (input.name.trim().length > 120) {
    throw validationFailed('Template name must be 120 characters or fewer.', {
      field: 'name',
    });
  }
  if (!input.subject || input.subject.trim().length === 0) {
    throw validationFailed('Template subject is required.', { field: 'subject' });
  }
  if (!input.html || input.html.trim().length === 0) {
    throw validationFailed('Template HTML is required.', { field: 'html' });
  }
}

export async function listTemplates(
  db: D1Database,
  options: { search?: string; category?: string; page?: number; pageSize?: number } = {},
): Promise<{ items: TemplateView[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, options.pageSize ?? 25));
  const where: string[] = [];
  const params: string[] = [];

  if (options.search) {
    where.push('(name LIKE ? OR subject LIKE ?)');
    params.push(`%${options.search}%`, `%${options.search}%`);
  }
  if (options.category) {
    where.push('category = ?');
    params.push(options.category);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM templates ${whereSql}`,
    params,
  );
  const rows = await all<TemplateRow>(
    db,
    `SELECT * FROM templates ${whereSql} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return { items: rows.map(toTemplateView), total: total?.n ?? 0, page, pageSize };
}

export async function getTemplate(db: D1Database, id: string): Promise<TemplateView | null> {
  const row = await first<TemplateRow>(db, `SELECT * FROM templates WHERE id = ?`, [id]);
  return row ? toTemplateView(row) : null;
}

export async function getTemplateRow(db: D1Database, id: string): Promise<TemplateRow | null> {
  return first<TemplateRow>(db, `SELECT * FROM templates WHERE id = ?`, [id]);
}

export async function createTemplate(
  db: D1Database,
  input: UpsertTemplateInput,
  createdBy?: string | null,
): Promise<TemplateView> {
  assertValid(input);

  const existing = await first<{ id: string }>(
    db,
    `SELECT id FROM templates WHERE lower(name) = lower(?)`,
    [input.name.trim()],
  );
  if (existing) {
    throw conflict('A template with this name already exists.', { field: 'name' });
  }

  const sanitized = sanitizeEmailHtml(input.html).html;
  const text = input.text?.trim() ? input.text : '';
  const variables = extractVariables(`${input.subject}\n${sanitized}\n${text}`);
  const now = nowIso();
  const id = newId();

  await run(
    db,
    `INSERT INTO templates (id, name, description, category, subject, html, text, variables, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name.trim(),
      input.description?.trim() || null,
      (input.category ?? 'general').trim() || 'general',
      input.subject,
      sanitized,
      text,
      JSON.stringify(variables),
      createdBy ?? null,
      now,
      now,
    ],
  );

  return (await getTemplate(db, id))!;
}

export async function updateTemplate(
  db: D1Database,
  id: string,
  input: Partial<UpsertTemplateInput>,
): Promise<TemplateView> {
  const existing = await getTemplateRow(db, id);
  if (!existing) {
    throw notFound('Template not found.');
  }

  const merged: UpsertTemplateInput = {
    name: input.name ?? existing.name,
    description: input.description === undefined ? existing.description : input.description,
    category: input.category ?? existing.category,
    subject: input.subject ?? existing.subject,
    html: input.html ?? existing.html,
    text: input.text ?? existing.text,
  };
  assertValid(merged);

  const sanitized = input.html ? sanitizeEmailHtml(merged.html).html : merged.html;
  const variables = extractVariables(`${merged.subject}\n${sanitized}\n${merged.text ?? ''}`);

  await run(
    db,
    `UPDATE templates
        SET name = ?, description = ?, category = ?, subject = ?, html = ?, text = ?,
            variables = ?, updated_at = ?
      WHERE id = ?`,
    [
      merged.name.trim(),
      merged.description?.trim() || null,
      (merged.category ?? 'general').trim() || 'general',
      merged.subject,
      sanitized,
      merged.text ?? '',
      JSON.stringify(variables),
      nowIso(),
      id,
    ],
  );

  return (await getTemplate(db, id))!;
}

export async function deleteTemplate(db: D1Database, id: string): Promise<void> {
  const usedBy = await first<{ n: number }>(
    db,
    `SELECT count(*) AS n FROM campaigns
      WHERE template_id = ? AND status NOT IN ('cancelled', 'failed')`,
    [id],
  );
  if ((usedBy?.n ?? 0) > 0) {
    throw conflict('This template is used by an active campaign and cannot be deleted.', {
      campaigns: usedBy?.n ?? 0,
    });
  }
  const res = await run(db, `DELETE FROM templates WHERE id = ?`, [id]);
  if ((res.meta?.changes ?? 0) === 0) {
    throw notFound('Template not found.');
  }
}

export async function duplicateTemplate(
  db: D1Database,
  id: string,
  createdBy?: string | null,
): Promise<TemplateView> {
  const source = await getTemplateRow(db, id);
  if (!source) {
    throw notFound('Template not found.');
  }

  let name = `${source.name} (copy)`;
  let suffix = 2;
  while (await first(db, `SELECT 1 AS n FROM templates WHERE lower(name) = lower(?)`, [name])) {
    name = `${source.name} (copy ${suffix})`;
    suffix += 1;
  }

  return createTemplate(
    db,
    {
      name,
      description: source.description,
      category: source.category,
      subject: source.subject,
      html: source.html,
      text: source.text,
    },
    createdBy,
  );
}
