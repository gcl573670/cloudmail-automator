import { env as testEnv } from 'cloudflare:workers';
import type { Env } from '../../src/env';
import { splitSqlStatements } from '../../src/database/sql';

/**
 * Bindings exposed to the test worker. The plugin types them as the generated
 * `Cloudflare.Env`; our application declares its own `Env` interface, so we
 * narrow once, here, instead of casting at every call site.
 */
export const env = testEnv as unknown as Env;

/** Fresh `Request` constructor (the global one is fine in workerd). */
export const TestRequest = Request;

/**
 * Loads every D1 migration file (sorted by file name, i.e. by migration
 * number) and applies them in order. Called from `beforeAll` so each test file
 * starts from the real production schema.
 */
export async function applyMigrations(): Promise<void> {
  const files = import.meta.glob('../../migrations/*.sql', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;

  const paths = Object.keys(files).sort();
  if (paths.length === 0) {
    throw new Error('No D1 migration files found under migrations/');
  }

  for (const path of paths) {
    const sql = files[path];
    if (!sql) continue;
    // Miniflare's `exec()` fails on multi-line statements, so migrations are
    // split and applied one statement at a time — same code path as the
    // Worker's own `execScript()`. Re-application is tolerated because tests
    // call this helper from several places: `IF NOT EXISTS` covers tables and
    // indexes, and `duplicate column` covers the one `ALTER TABLE` migration.
    for (const statement of splitSqlStatements(sql)) {
      try {
        await env.DB.prepare(statement).run();
      } catch (err) {
        const message = String(err);
        if (/duplicate column name|already exists/i.test(message)) continue;
        throw err;
      }
    }
  }
}

/** Deletes every row from all application tables (keeps the schema). */
export async function truncateData(): Promise<void> {
  const tables = await env.DB.prepare(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
        AND name NOT LIKE '_cf_%'
        AND name NOT LIKE 'd1_%'
      ORDER BY name`,
  ).all<{ name: string }>();

  await env.DB.exec('PRAGMA foreign_keys = OFF;');
  for (const row of tables.results) {
    await env.DB.exec(`DELETE FROM "${row.name}";`);
  }
  await env.DB.exec('PRAGMA foreign_keys = ON;');
}

/** Convenience: run a request against the Worker's fetch handler. */
export async function call(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: any; headers: Headers }> {
  const mod = (await import('cloudflare:workers')) as unknown as {
    exports: { default: { fetch: (request: Request) => Promise<Response> } };
  };
  const response = await mod.exports.default.fetch(new Request(`http://localhost${path}`, init));
  const text = await response.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep raw text */
  }
  return { status: response.status, body, headers: response.headers };
}

// ---------------------------------------------------------------------------
// Session helper: bootstrap the first administrator once per test file.
// ---------------------------------------------------------------------------

export const ADMIN_EMAIL = 'admin@example.test';
export const ADMIN_PASSWORD = 'AdminPassw0rd123';

export interface AuthSession {
  cookie: string;
  csrf: string;
  /** Headers to merge into `RequestInit` for authenticated calls. */
  headers: Record<string, string>;
}

function sessionCookieFrom(headers: Headers): string {
  const raw = headers.get('set-cookie') ?? '';
  const pair = raw.split(';')[0] ?? '';
  if (!pair.startsWith('cm_session=')) {
    throw new Error(`No session cookie in response: ${raw}`);
  }
  return pair;
}

/**
 * Ensures the instance has an administrator and returns an authenticated
 * session (cookie + CSRF token) for use with {@link call}.
 */
export async function bootstrapAdmin(): Promise<AuthSession> {
  await applyMigrations();

  const status = await call('/api/setup/status');
  let csrf: string;
  let cookie: string;

  if (status.body?.data?.needsSetup) {
    const setup = await call('/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'test-setup-admin-token',
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
      }),
    });
    if (setup.status !== 201) {
      throw new Error(`setup failed: ${setup.status} ${JSON.stringify(setup.body)}`);
    }
    csrf = setup.body.data.csrfToken;
    cookie = sessionCookieFrom(setup.headers);
  } else {
    const login = await call('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    if (login.status !== 200) {
      throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);
    }
    csrf = login.body.data.csrfToken;
    cookie = sessionCookieFrom(login.headers);
  }

  return {
    cookie,
    csrf,
    headers: {
      cookie,
      'x-csrf-token': csrf,
      'content-type': 'application/json',
    },
  };
}

/** JSON request helper bound to a session. */
export async function authed(
  session: AuthSession,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const res = await call(path, {
    method: init.method ?? 'GET',
    headers: session.headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: res.status, body: res.body };
}

/** Inserts a subscribed contact directly (unit-test speed). */
export async function seedContact(
  email: string,
  options: { status?: string; firstName?: string } = {},
): Promise<string> {
  const { newId, nowIso } = await import('../../src/lib/ids');
  const id = newId();
  const now = nowIso();
  const normalized = email.toLowerCase();
  const status = options.status ?? 'subscribed';
  await env.DB.prepare(
    `INSERT INTO contacts (id, email, normalized_email, first_name, status, tags, custom_fields,
        consent_at, consent_source, subscribed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', '{}', ?, 'test', ?, ?, ?)`,
  )
    .bind(
      id,
      email,
      normalized,
      options.firstName ?? null,
      status,
      status === 'subscribed' ? now : null,
      status === 'subscribed' ? now : null,
      now,
      now,
    )
    .run();
  return id;
}

/** Creates a list and returns its id. */
export async function seedList(name: string): Promise<string> {
  const { newId, nowIso } = await import('../../src/lib/ids');
  const id = newId();
  await env.DB.prepare(
    `INSERT INTO email_lists (id, name, description, created_at, updated_at) VALUES (?, ?, '', ?, ?)`,
  )
    .bind(id, name, nowIso(), nowIso())
    .run();
  return id;
}

/** Adds a contact to a list. */
export async function addToList(listId: string, contactId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at) VALUES (?, ?, datetime('now'))`,
  )
    .bind(listId, contactId)
    .run();
}

/** Creates a simple template and returns its id. */
export async function seedTemplate(
  name: string,
  overrides: { html?: string; subject?: string; text?: string } = {},
): Promise<string> {
  const { newId, nowIso } = await import('../../src/lib/ids');
  const id = newId();
  await env.DB.prepare(
    `INSERT INTO templates (id, name, description, category, subject, html, text, variables, created_at, updated_at)
     VALUES (?, ?, '', 'general', ?, ?, ?, '[]', ?, ?)`,
  )
    .bind(
      id,
      name,
      overrides.subject ?? 'Hello {{first_name}}',
      overrides.html ??
        '<html><body><p>Hi {{first_name}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a></body></html>',
      overrides.text ?? 'Hi {{first_name}}. Unsubscribe: {{unsubscribe_url}}',
      nowIso(),
      nowIso(),
    )
    .run();
  return id;
}

/**
 * Makes the environment able to send: enables the seeded Brevo provider with
 * a local safety limit (its test credential is bound in vitest config) and
 * opens the sending window around the clock so time-of-day gates never make
 * tests flaky.
 */
export async function configureSendable(dailyLimit = 500): Promise<void> {
  await env.DB.prepare(
    `UPDATE providers SET enabled = 1, daily_limit = ?, health_status = 'unknown', updated_at = ?
      WHERE slug = 'brevo'`,
  )
    .bind(dailyLimit, new Date().toISOString())
    .run();

  const { updateSettings } = await import('../../src/database/settings');
  // Identical start/end disables the window check (see isWithinSendingWindow),
  // which keeps tests independent of the wall clock.
  await updateSettings(env.DB, { sendingWindowStart: '00:00', sendingWindowEnd: '00:00' }, null);
}

/** Enables the emergency stop / global pause for gating tests. */
export async function setEmergencyStop(enabled: boolean): Promise<void> {
  const { updateSettings } = await import('../../src/database/settings');
  await updateSettings(env.DB, { emergencyStop: enabled }, null);
}
