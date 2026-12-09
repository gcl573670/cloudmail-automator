import { beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  type AuthSession,
} from './helpers';

describe('authentication and CSRF', () => {
  let session: AuthSession;

  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
  });

  it('reports setup as completed once an administrator exists', async () => {
    const res = await call('/api/setup/status');
    expect(res.status).toBe(200);
    expect(res.body.data.needsSetup).toBe(false);
    expect(res.body.data.hasSetupToken).toBe(true);
  });

  it('rejects a second setup attempt with 409', async () => {
    const res = await call('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'test-setup-admin-token',
        email: 'other@example.test',
        password: 'AnotherPassw0rd',
      }),
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('conflict');
  });

  it('rejects login with a wrong password and never reveals which field failed', async () => {
    const res = await call('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: 'wrong-password' }),
    });
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid email or password.');
  });

  it('returns 401 for authenticated routes without a session cookie', async () => {
    const res = await call('/api/contacts');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('returns 403 when the CSRF token is missing on a write', async () => {
    const res = await call('/api/contacts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: session.cookie },
      body: JSON.stringify({
        email: 'csrf@example.test',
        consent: { source: 'x', confirmed: false },
      }),
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('returns 403 when the CSRF token is wrong', async () => {
    const res = await call('/api/contacts', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        'x-csrf-token': 'not-the-real-token',
      },
      body: JSON.stringify({
        email: 'csrf2@example.test',
        consent: { source: 'x', confirmed: false },
      }),
    });
    expect(res.status).toBe(403);
  });

  it('returns the current user from /api/auth/me', async () => {
    const res = await authed(session, '/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe(ADMIN_EMAIL);
    expect(res.body.data.user.role).toBe('admin');
    expect(res.body.data.csrfToken).toBe(session.csrf);
  });

  it('performs a full logout and then requires authentication again', async () => {
    const logout = await authed(session, '/api/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(200);

    const me = await call('/api/auth/me', { headers: { cookie: session.cookie } });
    // The row is gone, so the cookie no longer resolves to a session.
    expect(me.status).toBe(401);

    // Re-login for any tests that run after this file's other assertions.
    const login = await call('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    expect(login.status).toBe(200);
    session.cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    session.csrf = login.body.data.csrfToken;
    session.headers.cookie = session.cookie;
    session.headers['x-csrf-token'] = session.csrf;
  });

  it('enforces the login rate limit for repeated failures', async () => {
    // Use a dedicated IP key so this burn cannot starve other test files.
    const ip = '203.0.113.50';
    let sawLimit = false;
    for (let i = 0; i < 25; i += 1) {
      const res = await call('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': ip,
        },
        body: JSON.stringify({ email: `probe-${i}@example.test`, password: 'whatever' }),
      });
      if (res.status === 429) {
        sawLimit = true;
        break;
      }
    }
    expect(sawLimit).toBe(true);
  });
});
