import { describe, expect, it } from 'vitest';
import { applyMigrations, call, env } from './helpers';

describe('worker smoke test', () => {
  it('applies D1 migrations and exposes a health endpoint', async () => {
    await applyMigrations();

    const tables = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'campaigns'`,
    ).first();
    expect(tables).not.toBeNull();

    const res = await call('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.service).toBe('cloudmail-automator');
  });

  it('returns a JSON 404 for unknown API routes', async () => {
    const res = await call('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe('not_found');
  });
});
