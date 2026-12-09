import type { Next } from 'hono';
import type { Env } from '../env';
import type { AppContext } from '../lib/context';
import { all, first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { AppError, unauthorized } from '../lib/errors';
import { secureToken, sha256Url, timingSafeEqual } from './crypto';

export const SESSION_COOKIE = 'cm_session';
export const CSRF_HEADER = 'x-csrf-token';
export const SESSION_TTL_HOURS = 12;
/** Sliding window: sessions are refreshed while the user stays active. */
export const SESSION_RENEW_AFTER_MS = 60 * 60 * 1000;

export interface SessionUser {
  id: string;
  email: string;
  role: 'admin' | 'operator';
  status: 'active' | 'disabled';
}

export interface SessionRecord {
  id: string;
  user_id: string;
  csrf_token: string;
  expires_at: string;
  last_seen_at: string;
}

export interface AuthContext {
  user: SessionUser;
  session: SessionRecord;
}

function cookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) {
    return out;
  }
  for (const chunk of header.split(';')) {
    const idx = chunk.indexOf('=');
    if (idx === -1) continue;
    const key = chunk.slice(0, idx).trim();
    const value = chunk.slice(idx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(value);
    }
  }
  return out;
}

function isSecureRequest(c: AppContext): boolean {
  if (c.req.header('x-forwarded-proto') === 'https') return true;
  return new URL(c.req.url).protocol === 'https:';
}

/**
 * Creates a session row and returns the raw token. Only the SHA-256 digest of
 * the token is stored, so the database never contains a usable credential.
 */
export async function createSession(
  env: Env,
  user: SessionUser,
  meta: { ip?: string; userAgent?: string } = {},
): Promise<{ token: string; csrfToken: string; expiresAt: string }> {
  requireSecret(env, 'SESSION_SECRET');
  const token = secureToken(32);
  const id = await sha256Url(token);
  const csrfToken = secureToken(24);
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  await run(
    env.DB,
    `INSERT INTO sessions (id, user_id, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      user.id,
      csrfToken,
      meta.ip ?? null,
      meta.userAgent ?? null,
      expiresAt,
      nowIso(),
      nowIso(),
    ],
  );

  return { token, csrfToken, expiresAt };
}

export function setSessionCookie(c: AppContext, token: string, expiresAt: string): void {
  const maxAge = Math.max(60, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  c.header('set-cookie', cookie(SESSION_COOKIE, token, maxAge, isSecureRequest(c)), {
    append: true,
  });
}

export function clearSessionCookie(c: AppContext): void {
  c.header('set-cookie', cookie(SESSION_COOKIE, '', 0, isSecureRequest(c)), {
    append: true,
  });
}

/** Loads the session + user for the current request, if any. */
export async function resolveSession(env: Env, c: AppContext): Promise<AuthContext | null> {
  const token = parseCookies(c.req.header('cookie'))[SESSION_COOKIE];
  if (!token) {
    return null;
  }
  const sessionId = await sha256Url(token);

  const session = await first<SessionRecord>(
    env.DB,
    `SELECT id, user_id, csrf_token, expires_at, last_seen_at
       FROM sessions WHERE id = ?`,
    [sessionId],
  );
  if (!session) {
    return null;
  }
  if (Date.parse(session.expires_at) <= Date.now()) {
    await run(env.DB, `DELETE FROM sessions WHERE id = ?`, [sessionId]);
    return null;
  }

  const user = await first<SessionUser>(
    env.DB,
    `SELECT id, email, role, status FROM users WHERE id = ?`,
    [session.user_id],
  );
  if (!user || user.status !== 'active') {
    await run(env.DB, `DELETE FROM sessions WHERE id = ?`, [sessionId]);
    return null;
  }

  // Sliding expiry, refreshed at most once an hour to keep write volume low.
  const lastSeen = Date.parse(session.last_seen_at);
  if (Number.isFinite(lastSeen) && Date.now() - lastSeen > SESSION_RENEW_AFTER_MS) {
    const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();
    await run(env.DB, `UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?`, [
      nowIso(),
      expiresAt,
      sessionId,
    ]);
    session.expires_at = expiresAt;
    session.last_seen_at = nowIso();
  }

  return { user, session };
}

export function requireSecret(env: Env, name: keyof Env): string {
  const value = env[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError(
      'internal_error',
      `Server is missing the required secret "${String(name)}". Configure it with \`wrangler secret put ${String(name)}\`.`,
      500,
    );
  }
  return value;
}

/**
 * Hono middleware: requires a valid session.
 * Also enforces CSRF for state-changing requests using the double-submit
 * pattern (token issued at login, echoed in the `x-csrf-token` header).
 */
export function requireAuth() {
  return async (c: AppContext, next: Next) => {
    const auth = await resolveSession(c.env, c);
    if (!auth) {
      throw unauthorized('Your session is invalid or has expired. Please sign in again.');
    }

    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const provided = c.req.header(CSRF_HEADER);
      if (!provided || !timingSafeEqual(provided, auth.session.csrf_token)) {
        throw new AppError(
          'forbidden',
          'CSRF validation failed. Reload the page and try again.',
          403,
        );
      }
    }

    c.set('auth', auth);
    await next();
  };
}

/** Reads the authenticated principal set by {@link requireAuth}. */
export function getAuth(c: AppContext): AuthContext {
  const auth = c.get('auth');
  if (!auth) {
    throw unauthorized();
  }
  return auth;
}

/** Deletes expired sessions. Called by the daily cleanup cron. */
export async function purgeExpiredSessions(env: Env): Promise<number> {
  const res = await run(env.DB, `DELETE FROM sessions WHERE expires_at <= ?`, [nowIso()]);
  return res.meta?.changes ?? 0;
}

/** Deletes every session of a user (used after password change). */
export async function revokeUserSessions(env: Env, userId: string): Promise<number> {
  const res = await run(env.DB, `DELETE FROM sessions WHERE user_id = ?`, [userId]);
  return res.meta?.changes ?? 0;
}

export async function listUserSessions(env: Env, userId: string): Promise<SessionRecord[]> {
  return all<SessionRecord>(
    env.DB,
    `SELECT id, user_id, csrf_token, expires_at, last_seen_at
       FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
    [userId],
  );
}

export { newId };
