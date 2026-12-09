import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { notFound } from '../lib/errors';
import { audit } from '../security/audit';
import {
  createTemplate,
  deleteTemplate,
  duplicateTemplate,
  getTemplate,
  listTemplates,
  updateTemplate,
} from '../templates/repository';
import { sanitizeEmailHtml } from '../templates/sanitize';
import { renderEmail, ensureUnsubscribeFooter, htmlToText } from '../templates/renderer';
import { validateTemplate } from '../templates/validate';
import { clientIp, getAuth, ok, paginationFrom, query, readJsonBody, requireAuth } from './helpers';

/**
 * Email templates (`/api/templates`).
 *
 * Every template is sanitized on write and validated before a campaign can be
 * activated (`POST /validate` is the same check the activation path uses).
 */
export const templateRoutes = new Hono<AppEnv>();

templateRoutes.use('*', requireAuth());

const MAX_PREVIEW_BYTES = 100 * 1024;

const templateSchema = z.object({
  name: z.string().trim().min(1, 'Template name is required.').max(120),
  description: z.string().max(1000).nullish(),
  category: z.string().max(60).optional(),
  subject: z.string().min(1, 'Subject line is required.').max(300),
  html: z.string().min(1, 'HTML content is required.'),
  text: z.string().max(200_000).optional(),
});

// ---------------------------------------------------------------------------
// Static routes before `/:id`
// ---------------------------------------------------------------------------

templateRoutes.get('/', async (c) => {
  const { page, pageSize } = paginationFrom(c);
  const result = await listTemplates(c.env.DB, {
    search: query(c, 'search'),
    category: query(c, 'category'),
    page,
    pageSize,
  });
  return ok(c, result);
});

templateRoutes.post('/', async (c) => {
  const body = await readJsonBody(c, templateSchema.parse);

  const template = await createTemplate(
    c.env.DB,
    {
      name: body.name,
      description: body.description ?? null,
      category: body.category,
      subject: body.subject,
      html: body.html,
      text: body.text,
    },
    getAuth(c).user.id,
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'template.created',
    targetType: 'template',
    targetId: template.id,
    metadata: { name: template.name },
    ipAddress: clientIp(c),
  });

  return ok(c, { template }, 201);
});

const validateSchema = z.object({
  subject: z.string().max(300).optional(),
  html: z.string(),
  text: z.string().max(200_000).optional(),
  knownVariables: z.array(z.string()).max(200).optional(),
});

templateRoutes.post('/validate', async (c) => {
  const body = await readJsonBody(c, validateSchema.parse);
  const result = validateTemplate({
    subject: body.subject,
    html: body.html,
    text: body.text,
    knownVariables: body.knownVariables,
  });
  return ok(c, {
    valid: result.valid,
    errors: result.errors,
    warnings: result.warnings,
    variables: result.variables,
    removedBySanitizer: result.removedBySanitizer,
  });
});

const previewSchema = z.object({
  subject: z.string().max(300).optional(),
  html: z.string().max(200_000),
  text: z.string().max(200_000).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

templateRoutes.post('/preview', async (c) => {
  const body = await readJsonBody(c, previewSchema.parse);

  const sample: Record<string, unknown> = {
    first_name: 'Ada',
    last_name: 'Lovelace',
    email: 'ada@example.com',
    company: 'Example Ltd',
    list_name: 'Newsletter',
    campaign_name: 'Preview',
    unsubscribe_url: `${c.env.APP_URL.replace(/\/$/, '')}/u/preview-token`,
    ...(body.data ?? {}),
  };

  const sanitized = sanitizeEmailHtml(body.html).html;
  const rendered = renderEmail(
    {
      subject: body.subject ?? '',
      html: sanitized,
      text: body.text,
    },
    sample,
  );
  const html = ensureUnsubscribeFooter(rendered.html, sample.unsubscribe_url as string, true);

  const truncated = new TextEncoder().encode(html).length > MAX_PREVIEW_BYTES;
  return ok(c, {
    subject: rendered.subject,
    html: truncated ? html.slice(0, MAX_PREVIEW_BYTES) : html,
    text: rendered.text || htmlToText(rendered.html),
    missingVariables: rendered.missing,
    truncated,
  });
});

// ---------------------------------------------------------------------------
// Single template
// ---------------------------------------------------------------------------

templateRoutes.get('/:id', async (c) => {
  const template = await getTemplate(c.env.DB, c.req.param('id'));
  if (!template) {
    throw notFound('Template not found.');
  }
  return ok(c, { template });
});

templateRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, templateSchema.partial().parse);

  const template = await updateTemplate(c.env.DB, id, body);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'template.updated',
    targetType: 'template',
    targetId: id,
    metadata: { changed: Object.keys(body) },
    ipAddress: clientIp(c),
  });

  return ok(c, { template });
});

templateRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  // `deleteTemplate` throws 409 when an active campaign still references it.
  await deleteTemplate(c.env.DB, id);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'template.deleted',
    targetType: 'template',
    targetId: id,
    ipAddress: clientIp(c),
  });

  return ok(c, { deleted: true });
});

templateRoutes.post('/:id/duplicate', async (c) => {
  const id = c.req.param('id');
  const template = await duplicateTemplate(c.env.DB, id, getAuth(c).user.id);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'template.duplicated',
    targetType: 'template',
    targetId: template.id,
    metadata: { sourceId: id },
    ipAddress: clientIp(c),
  });

  return ok(c, { template }, 201);
});
