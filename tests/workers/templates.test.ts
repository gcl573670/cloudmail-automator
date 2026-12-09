import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  authed,
  bootstrapAdmin,
  seedList,
  seedTemplate,
  type AuthSession,
} from './helpers';

describe('templates: validation, sanitising and preview', () => {
  let session: AuthSession;

  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
  });

  const VALID_HTML =
    '<html><body><h1>Hi {{first_name}}</h1><p>{{company}}</p>' +
    '<a href="{{unsubscribe_url}}">Unsubscribe</a></body></html>';

  it('rejects a template with no HTML', async () => {
    const res = await authed(session, '/api/templates/validate', {
      method: 'POST',
      body: { subject: 'x', html: '   ' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.valid).toBe(false);
    expect(res.body.data.errors.some((e: any) => e.code === 'empty_html')).toBe(true);
  });

  it('requires an unsubscribe link in marketing content', async () => {
    const res = await authed(session, '/api/templates/validate', {
      method: 'POST',
      body: { subject: 'Hello', html: '<html><body><p>No way out</p></body></html>' },
    });
    expect(res.body.data.valid).toBe(false);
    expect(res.body.data.errors.some((e: any) => e.code === 'missing_unsubscribe_link')).toBe(true);
  });

  it('accepts a well-formed template and reports its variables', async () => {
    const res = await authed(session, '/api/templates/validate', {
      method: 'POST',
      body: { subject: 'Hi {{first_name}}', html: VALID_HTML },
    });
    expect(res.body.data.valid).toBe(true);
    expect(res.body.data.variables).toContain('first_name');
    expect(res.body.data.variables).toContain('unsubscribe_url');
  });

  it('creates a template and sanitises script tags out of the HTML', async () => {
    const res = await authed(session, '/api/templates', {
      method: 'POST',
      body: {
        name: 'Sanitised newsletter',
        subject: 'News {{first_name}}',
        html: `${VALID_HTML}<script>alert(1)</script>`,
        text: 'News. Unsubscribe: {{unsubscribe_url}}',
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.template.id).toBeTruthy();
    expect(res.body.data.template.html).not.toContain('<script');
  });

  it('refuses duplicate template names with 409', async () => {
    const res = await authed(session, '/api/templates', {
      method: 'POST',
      body: { name: 'Sanitised newsletter', subject: 'x', html: VALID_HTML },
    });
    expect(res.status).toBe(409);
  });

  it('renders a preview with sample data and lists missing variables', async () => {
    const res = await authed(session, '/api/templates/preview', {
      method: 'POST',
      body: {
        subject: 'Hello {{first_name}}',
        html: '<p>Hi {{first_name}}, from {{mystery_field}}</p><a href="{{unsubscribe_url}}">bye</a>',
        data: { first_name: 'Ada' },
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.subject).toBe('Hello Ada');
    expect(res.body.data.html).toContain('Hi Ada');
    expect(res.body.data.missingVariables).toContain('mystery_field');
    expect(res.body.data.truncated).toBe(false);
  });

  it('duplicates a template with a unique copy name', async () => {
    const id = await seedTemplate('Source template');
    const res = await authed(session, `/api/templates/${id}/duplicate`, { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.body.data.template.name).toContain('(copy)');
    expect(res.body.data.template.id).not.toBe(id);
  });

  it('updates a template through PATCH', async () => {
    const id = await seedTemplate('Patch target');
    const res = await authed(session, `/api/templates/${id}`, {
      method: 'PATCH',
      body: { subject: 'New subject {{email}}' },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.template.subject).toBe('New subject {{email}}');
    expect(res.body.data.template.variables).toContain('email');
  });

  it('404s an unknown template', async () => {
    const res = await authed(session, '/api/templates/does-not-exist');
    expect(res.status).toBe(404);
  });

  it('refuses to delete a template that an active campaign uses', async () => {
    const templateId = await seedTemplate('In use');
    const listId = await seedList('For template test');
    const campaign = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'Template usage',
        subject: 's',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'news@acme.example',
      },
    });
    expect(campaign.status).toBe(201);

    const res = await authed(session, `/api/templates/${templateId}`, { method: 'DELETE' });
    expect(res.status).toBe(409);

    // After deleting the draft campaign the template becomes deletable.
    await authed(session, `/api/campaigns/${campaign.body.data.campaign.id}`, {
      method: 'DELETE',
    });
    const retry = await authed(session, `/api/templates/${templateId}`, { method: 'DELETE' });
    expect(retry.status).toBe(200);
  });
});
