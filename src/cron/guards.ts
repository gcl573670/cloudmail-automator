import type { Env } from '../env';
import type { AppContext } from '../lib/context';
import { first, run } from '../database/db';
import { newId, nowIso } from '../lib/ids';
import { AppError, rateLimited, unauthorized } from '../lib/errors';
import { consumeRateLimit, RATE_LIMITS } from '../security/rateLimit';
import { timingSafeEqual } from '../security/crypto';

/**
 * Guards for the cron-job.org endpoints.
 *
 * Three independent protections:
 *   1. constant-time bearer token comparison against the `CRON_SECRET`
 *   2. per-endpoint fixed-window rate limiting
 *   3. an idempotency key derived from the schedule bucket, so a duplicated
 *      or retried invocation performs the work exactly once
 */

export interface RunHandle {
  id: string;
  endpoint: string;
  runKey: string;
  duplicate: boolean;
}

export function verifyCronSecret(env: Env, authorization: string | undefined): boolean {
  const expected = env.CRON_SECRET;
  if (!expected || expected.length === 0) {
    // Fail closed: if the secret was never configured, no schedule may run.
    return false;
  }
  if (!authorization) return false;
  const prefix = 'bearer ';
  if (authorization.length <= prefix.length) return false;
  if (authorization.slice(0, prefix.length).toLowerCase() !== prefix) return false;
  return timingSafeEqual(authorization.slice(prefix.length).trim(), expected);
}

/** Throws `401` unless the request carries a valid bearer secret. */
export async function requireCronAuth(c: AppContext): Promise<void> {
  const header = c.req.header('authorization');
  if (!verifyCronSecret(c.env, header)) {
    throw unauthorized('Invalid or missing cron bearer token.');
  }
}

export async function enforceCronRateLimit(c: AppContext, endpoint: string): Promise<void> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  const result = await consumeRateLimit(c.env.DB, `cron:${endpoint}:${ip}`, RATE_LIMITS.cron);
  if (!result.allowed) {
    throw rateLimited('Cron invocation rate limit exceeded for this endpoint.');
  }
}

/** `dispatch:2026-12-08T10:01` — one bucket per schedule tick. */
export function runKeyFor(endpoint: string, bucketMs: number, at = Date.now()): string {
  const bucket = new Date(Math.floor(at / bucketMs) * bucketMs);
  return `${endpoint}:${bucket.toISOString()}`;
}

/**
 * Records the start of a run. Returns `duplicate: true` when this exact
 * bucket was already executed (the unique index makes this race-safe).
 */
export async function beginRun(
  env: Env,
  endpoint: string,
  runKey: string,
  triggerSource: string,
): Promise<RunHandle> {
  const id = newId();
  try {
    await run(
      env.DB,
      `INSERT INTO cron_executions (id, endpoint, run_key, status, trigger_source, started_at)
       VALUES (?, ?, ?, 'running', ?, ?)`,
      [id, endpoint, runKey, triggerSource, nowIso()],
    );
    return { id, endpoint, runKey, duplicate: false };
  } catch (err) {
    if (String(err).toLowerCase().includes('unique')) {
      const existing = await first<{ id: string }>(
        env.DB,
        `SELECT id FROM cron_executions WHERE endpoint = ? AND run_key = ?`,
        [endpoint, runKey],
      );
      return { id: existing?.id ?? id, endpoint, runKey, duplicate: true };
    }
    throw err;
  }
}

export async function finishRun(
  env: Env,
  handle: RunHandle,
  status: 'succeeded' | 'failed',
  result: Record<string, unknown>,
  error?: string,
  startedAtMs?: number,
): Promise<void> {
  const durationMs = startedAtMs ? Date.now() - startedAtMs : null;
  await run(
    env.DB,
    `UPDATE cron_executions
        SET status = ?, result = ?, error = ?, duration_ms = ?, finished_at = ?
      WHERE id = ? AND status = 'running'`,
    [
      status,
      JSON.stringify(result),
      error ? error.slice(0, 1000) : null,
      durationMs,
      nowIso(),
      handle.id,
    ],
  );
}

/**
 * Marks a duplicate invocation so operators can see it happened.
 *
 * The original row keeps its `succeeded`/`failed` status — a re-fired
 * schedule tick must not erase the outcome of the run that actually
 * happened. Duplicates are counted instead.
 */
export async function recordDuplicate(env: Env, handle: RunHandle): Promise<void> {
  await run(
    env.DB,
    `UPDATE cron_executions
        SET duplicate_count = duplicate_count + 1,
            last_duplicate_at = COALESCE(last_duplicate_at, ?)
      WHERE id = ?`,
    [nowIso(), handle.id],
  );
}

/** Wraps a job with idempotency, timing and error capture. */
export async function runCronJob<T>(
  env: Env,
  options: {
    endpoint: string;
    bucketMs: number;
    triggerSource: string;
    job: () => Promise<T>;
  },
): Promise<
  | { duplicate: true; runKey: string }
  | { duplicate: false; runKey: string; durationMs: number; result: T }
> {
  const startedAtMs = Date.now();
  const runKey = runKeyFor(options.endpoint, options.bucketMs, startedAtMs);
  const handle = await beginRun(env, options.endpoint, runKey, options.triggerSource);

  if (handle.duplicate) {
    await recordDuplicate(env, handle);
    return { duplicate: true, runKey };
  }

  try {
    const result = await options.job();
    await finishRun(
      env,
      handle,
      'succeeded',
      result as Record<string, unknown>,
      undefined,
      startedAtMs,
    );
    return { duplicate: false, runKey, durationMs: Date.now() - startedAtMs, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishRun(env, handle, 'failed', {}, message, startedAtMs);
    throw err instanceof AppError
      ? err
      : new AppError('internal_error', `Cron job ${options.endpoint} failed: ${message}`, 500);
  }
}

/** Schedule buckets, matching the recommended cron-job.org cadence. */
export const CRON_BUCKETS = {
  dispatch: 60_000,
  process: 60_000,
  reconcile: 15 * 60_000,
  cleanup: 24 * 60 * 60_000,
} as const;
