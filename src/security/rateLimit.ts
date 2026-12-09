import { first, run } from '../database/db';
import { nowIso } from '../lib/ids';
import { rateLimited } from '../lib/errors';

/**
 * D1-backed fixed-window rate limiter.
 *
 * KV was rejected on purpose: Cloudflare KV writes are eventually consistent
 * (up to 60 s), which makes rate limiting both leaky and impossible to test
 * deterministically. D1 gives strong consistency, works on the free plan and
 * keeps counters in the same database as everything else.
 */
export interface RateLimitRule {
  /** Maximum number of allowed requests inside the window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  resetAt: string;
}

function windowStartFor(windowMs: number, at = Date.now()): number {
  return Math.floor(at / windowMs) * windowMs;
}

/**
 * Increments and reads the counter for `key`.
 * Never throws for unknown keys; returns `allowed: false` only when the limit
 * has been exceeded.
 */
export async function consumeRateLimit(
  db: D1Database,
  key: string,
  rule: RateLimitRule,
  at: number = Date.now(),
): Promise<RateLimitResult> {
  const windowStartMs = windowStartFor(rule.windowMs, at);
  const windowKey = `${key}:${windowStartMs}`;
  const expiresAt = new Date(windowStartMs + rule.windowMs).toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO rate_limits (key, window_start, count, expires_at)
         VALUES (?, ?, 0, ?)
         ON CONFLICT (key) DO NOTHING`,
      )
      .bind(windowKey, new Date(windowStartMs).toISOString(), expiresAt),
    db.prepare(`UPDATE rate_limits SET count = count + 1 WHERE key = ?`).bind(windowKey),
  ]);

  const row = await first<{ count: number }>(db, `SELECT count FROM rate_limits WHERE key = ?`, [
    windowKey,
  ]);
  const count = row?.count ?? 1;
  const allowed = count <= rule.limit;

  return {
    allowed,
    count,
    limit: rule.limit,
    remaining: Math.max(0, rule.limit - count),
    resetAt: expiresAt,
  };
}

/** Read-only view of the current counter (no increment). */
export async function peekRateLimit(
  db: D1Database,
  key: string,
  rule: RateLimitRule,
  at: number = Date.now(),
): Promise<RateLimitResult> {
  const windowStartMs = windowStartFor(rule.windowMs, at);
  const windowKey = `${key}:${windowStartMs}`;
  const row = await first<{ count: number }>(db, `SELECT count FROM rate_limits WHERE key = ?`, [
    windowKey,
  ]);
  const count = row?.count ?? 0;
  return {
    allowed: count < rule.limit,
    count,
    limit: rule.limit,
    remaining: Math.max(0, rule.limit - count),
    resetAt: new Date(windowStartMs + rule.windowMs).toISOString(),
  };
}

/**
 * Consumes one unit of the budget and throws `429` when exhausted.
 */
export async function enforceRateLimit(
  db: D1Database,
  key: string,
  rule: RateLimitRule,
  message = 'Too many requests. Please retry later.',
): Promise<RateLimitResult> {
  const result = await consumeRateLimit(db, key, rule);
  if (!result.allowed) {
    const err = rateLimited(message);
    throw err;
  }
  return result;
}

/** Deletes expired counters. Called by the cleanup cron. */
export async function purgeExpiredRateLimits(db: D1Database): Promise<number> {
  const res = await run(db, `DELETE FROM rate_limits WHERE expires_at <= ?`, [nowIso()]);
  return res.meta?.changes ?? 0;
}

/** Predefined rules used across the application. */
export const RATE_LIMITS = {
  /** Login attempts per IP. */
  loginIp: { limit: 20, windowMs: 15 * 60 * 1000 },
  /** Login attempts per email address. */
  loginEmail: { limit: 5, windowMs: 15 * 60 * 1000 },
  /** First-administrator setup attempts per IP. */
  setup: { limit: 10, windowMs: 60 * 60 * 1000 },
  /** Public unsubscribe submissions per IP. */
  unsubscribe: { limit: 30, windowMs: 15 * 60 * 1000 },
  /** Cron endpoint invocations per endpoint. */
  cron: { limit: 30, windowMs: 60 * 1000 },
  /** Webhook deliveries per IP. */
  webhook: { limit: 120, windowMs: 60 * 1000 },
  /** Generic API safety net for authenticated writes. */
  apiWrite: { limit: 60, windowMs: 60 * 1000 },
} as const satisfies Record<string, RateLimitRule>;
