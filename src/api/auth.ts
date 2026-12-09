import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext, AppEnv } from '../lib/context';
import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { AppError, conflict, unauthorized, validationFailed } from '../lib/errors';
import { hashPassword, verifyPassword, timingSafeEqual, secureToken } from '../security/crypto';
import {
  createSession,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  getAuth,
  revokeUserSessions,
  SESSION_TTL_HOURS,
} from '../security/session';
import { enforceRateLimit, RATE_LIMITS } from '../security/rateLimit';
import { audit } from '../security/audit';
import { clientIp, ok, readJsonBody, userAgent } from './helpers';

export const authRoutes = new Hono<AppEnv>();

const passwordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters.')
  .max(200, 'Password must be 200 characters or fewer.')
  .refine((v) => /[A-Za-z]/.test(v), 'Password must contain at least one letter.')
  .refine((v) => /[0-9]/.test(v), 'Password must contain at least one digit.');

const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email address.');

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: 'admin' | 'operator';
  status: 'active' | 'disabled';
  failed_logins: number;
  locked_until: string | null;
  last_login_at: string | null;
  created_at: string;
}

function toUserView(row: UserRow) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  };
}

async function countUsers(env: AppContext['env']): Promise<number> {
  const row = await first<{ n: number }>(env.DB, `SELECT count(*) AS n FROM users`);
  return row?.n ?? 0;
}

/**
 * A hash of a random string, computed when the account does not exist so that
 * a missing user and a wrong password take comparable CPU time.
 */
let dummyHashPromise: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(secureToken(16));
  }
  return dummyHashPromise;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

authRoutes.get('/setup/status', async (c) => {
  const users = await countUsers(c.env);
  return ok(c, {
    needsSetup: users === 0,
    hasSetupToken: Boolean(c.env.SETUP_ADMIN_TOKEN),
  });
});

const setupSchema = z.object({
  token: z.string().min(1, 'Setup token is required.'),
  email: emailSchema,
  password: passwordSchema,
});

/**
 * Creates the very first administrator.
 * Enabled only while the `users` table is empty, guarded by a single-use
 * token and a per-IP rate limit.
 */
authRoutes.post('/setup', async (c) => {
  await enforceRateLimit(
    c.env.DB,
    `setup:${clientIp(c) ?? 'unknown'}`,
    RATE_LIMITS.setup,
    'Too many setup attempts. Try again later.',
  );

  const body = await readJsonBody(c, setupSchema.parse);

  const users = await countUsers(c.env);
  if (users > 0) {
    throw conflict('Setup has already been completed.');
  }

  const expected = c.env.SETUP_ADMIN_TOKEN;
  if (!expected || !timingSafeEqual(body.token, expected)) {
    throw unauthorized('Invalid setup token.');
  }

  const existing = await first<{ id: string }>(
    c.env.DB,
    `SELECT id FROM users WHERE lower(email) = lower(?)`,
    [body.email],
  );
  if (existing) {
    throw conflict('That email address is already registered.');
  }

  const id = newId();
  const now = nowIso();
  const passwordHash = await hashPassword(body.password);

  await run(
    c.env.DB,
    `INSERT INTO users (id, email, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'admin', 'active', ?, ?)`,
    [id, body.email, passwordHash, now, now],
  );

  const user: UserRow = {
    id,
    email: body.email,
    password_hash: passwordHash,
    role: 'admin',
    status: 'active',
    failed_logins: 0,
    locked_until: null,
    last_login_at: now,
    created_at: now,
  };

  const session = await createSession(c.env, user, {
    ip: clientIp(c) ?? undefined,
    userAgent: userAgent(c) ?? undefined,
  });
  setSessionCookie(c, session.token, session.expiresAt);

  await audit(c.env.DB, {
    actorUserId: id,
    actorType: 'user',
    action: 'setup.completed',
    targetType: 'user',
    targetId: id,
    ipAddress: clientIp(c),
  });

  return ok(c, { user: toUserView(user), csrfToken: session.csrfToken }, 201);
});

// ---------------------------------------------------------------------------
// Login / logout / session
// ---------------------------------------------------------------------------

const loginSchema = z.object({
  email: z.string().trim().min(1, 'Email is required.'),
  password: z.string().min(1, 'Password is required.'),
});

authRoutes.post('/auth/login', async (c) => {
  const ip = clientIp(c) ?? 'unknown';
  await enforceRateLimit(
    c.env.DB,
    `login:ip:${ip}`,
    RATE_LIMITS.loginIp,
    'Too many sign-in attempts from this address. Try again in 15 minutes.',
  );

  const body = await readJsonBody(c, loginSchema.parse);
  const emailKey = body.email.toLowerCase();
  await enforceRateLimit(
    c.env.DB,
    `login:email:${emailKey}`,
    RATE_LIMITS.loginEmail,
    'Too many sign-in attempts for this account. Try again in 15 minutes.',
  );

  const row = await first<UserRow>(c.env.DB, `SELECT * FROM users WHERE lower(email) = ?`, [
    emailKey,
  ]);

  const storedHash = row?.password_hash ?? (await dummyHash());
  const passwordOk = await verifyPassword(body.password, storedHash);

  if (!row || !passwordOk || row.status !== 'active') {
    if (row && row.status === 'active') {
      const failed = row.failed_logins + 1;
      const lockedUntil =
        failed >= 10 ? new Date(Date.now() + 15 * 60_000).toISOString() : row.locked_until;
      await run(
        c.env.DB,
        `UPDATE users SET failed_logins = ?, locked_until = ?, updated_at = ? WHERE id = ?`,
        [failed, lockedUntil, nowIso(), row.id],
      );
      if (lockedUntil && Date.parse(lockedUntil) > Date.now()) {
        throw new AppError(
          'rate_limited',
          'Account temporarily locked after too many failed attempts. Try again in 15 minutes.',
          429,
        );
      }
    }
    await audit(c.env.DB, {
      actorType: 'system',
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: row?.id ?? null,
      metadata: { email: emailKey },
      ipAddress: ip,
    });
    throw unauthorized('Invalid email or password.');
  }

  if (row.locked_until && Date.parse(row.locked_until) > Date.now()) {
    throw new AppError(
      'rate_limited',
      'Account temporarily locked after too many failed attempts. Try again in 15 minutes.',
      429,
    );
  }

  const now = nowIso();
  await run(
    c.env.DB,
    `UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ?, updated_at = ?
      WHERE id = ?`,
    [now, now, row.id],
  );

  const session = await createSession(c.env, row, {
    ip,
    userAgent: userAgent(c) ?? undefined,
  });
  setSessionCookie(c, session.token, session.expiresAt);

  await audit(c.env.DB, {
    actorUserId: row.id,
    actorType: 'user',
    action: 'auth.login',
    targetType: 'user',
    targetId: row.id,
    ipAddress: ip,
  });

  return ok(c, { user: toUserView(row), csrfToken: session.csrfToken });
});

authRoutes.post('/auth/logout', requireAuth(), async (c) => {
  const auth = getAuth(c);
  await run(c.env.DB, `DELETE FROM sessions WHERE id = ?`, [auth.session.id]);
  clearSessionCookie(c);
  await audit(c.env.DB, {
    actorUserId: auth.user.id,
    actorType: 'user',
    action: 'auth.logout',
    targetType: 'user',
    targetId: auth.user.id,
    ipAddress: clientIp(c),
  });
  return ok(c, { loggedOut: true });
});

authRoutes.get('/auth/me', requireAuth(), async (c) => {
  const auth = getAuth(c);
  const row = await first<UserRow>(c.env.DB, `SELECT * FROM users WHERE id = ?`, [auth.user.id]);
  if (!row) {
    clearSessionCookie(c);
    throw unauthorized();
  }
  return ok(c, { user: toUserView(row), csrfToken: auth.session.csrf_token });
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required.'),
  newPassword: passwordSchema,
});

authRoutes.post('/auth/password', requireAuth(), async (c) => {
  const auth = getAuth(c);
  const body = await readJsonBody(c, passwordChangeSchema.parse);

  const row = await first<UserRow>(c.env.DB, `SELECT * FROM users WHERE id = ?`, [auth.user.id]);
  if (!row) {
    throw unauthorized();
  }

  const okPassword = await verifyPassword(body.currentPassword, row.password_hash);
  if (!okPassword) {
    throw unauthorized('The current password is incorrect.');
  }
  if (body.currentPassword === body.newPassword) {
    throw validationFailed('The new password must be different from the current one.', {
      field: 'newPassword',
    });
  }

  const hash = await hashPassword(body.newPassword);
  await run(
    c.env.DB,
    `UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL, updated_at = ?
      WHERE id = ?`,
    [hash, nowIso(), row.id],
  );

  // Keep the current session, drop every other one.
  await run(c.env.DB, `DELETE FROM sessions WHERE user_id = ? AND id <> ?`, [
    row.id,
    auth.session.id,
  ]);
  const revoked = await first<{ n: number }>(
    c.env.DB,
    `SELECT count(*) AS n FROM sessions WHERE user_id = ?`,
    [row.id],
  );

  await audit(c.env.DB, {
    actorUserId: row.id,
    actorType: 'user',
    action: 'auth.password_changed',
    targetType: 'user',
    targetId: row.id,
    ipAddress: clientIp(c),
  });

  return ok(c, {
    changed: true,
    remainingSessions: revoked?.n ?? 1,
    sessionTtlHours: SESSION_TTL_HOURS,
  });
});

/** Lists active sessions of the signed-in user (security transparency). */
authRoutes.get('/auth/sessions', requireAuth(), async (c) => {
  const auth = getAuth(c);
  const rows = await all<{
    id: string;
    expires_at: string;
    last_seen_at: string;
    ip_address: string | null;
    user_agent: string | null;
  }>(
    c.env.DB,
    `SELECT id, expires_at, last_seen_at, ip_address, user_agent
       FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT 50`,
    [auth.user.id],
  );
  return ok(
    c,
    rows.map((r) => ({
      // Session ids are stored hashed; expose a stable short reference only.
      ref: r.id.slice(0, 12),
      current: r.id === auth.session.id,
      expiresAt: r.expires_at,
      lastSeenAt: r.last_seen_at,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
    })),
  );
});

/** Convenience used by tests to revoke all sessions of a user. */
export async function revokeAllSessions(env: AppContext['env'], userId: string): Promise<number> {
  return revokeUserSessions(env, userId);
}
