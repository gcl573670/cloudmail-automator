import type { Context } from 'hono';
import type { AppContext } from '../lib/context';
import { AppError, payloadTooLarge, validationFailed } from '../lib/errors';

/** Standard success envelope. */
export function ok<T>(c: Context, data: T, status: 200 | 201 = 200): Response {
  return c.json({ ok: true, data }, status);
}

/** Standard failure envelope (used by route handlers that build errors). */
export function fail(
  c: Context,
  code: string,
  message: string,
  status: number,
  details?: unknown,
): Response {
  return c.json(
    { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } },
    status as 400,
  );
}

export const MAX_JSON_BODY_BYTES = 6 * 1024 * 1024;

/**
 * Reads and validates a JSON body.
 * Throws `AppError` with zod details so the client can highlight fields.
 */
export async function readJsonBody<T>(
  c: AppContext,
  parse: (input: unknown) => T,
  options: { required?: boolean } = {},
): Promise<T> {
  const required = options.required ?? true;
  const raw = await c.req.text();

  if (!raw || raw.trim().length === 0) {
    if (required) {
      throw validationFailed('A JSON request body is required.');
    }
    return parse({});
  }

  if (new TextEncoder().encode(raw).length > MAX_JSON_BODY_BYTES) {
    throw payloadTooLarge('Request body exceeds 6 MB.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw validationFailed('Request body is not valid JSON.');
  }

  try {
    return parse(parsed);
  } catch (err) {
    if (err && typeof err === 'object' && 'issues' in err) {
      const issues = (err as { issues: Array<{ path: (string | number)[]; message: string }> })
        .issues;
      throw validationFailed(issues[0]?.message ?? 'The request payload is invalid.', {
        issues: issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    throw err;
  }
}

export interface Pagination {
  page: number;
  pageSize: number;
}

export function paginationFrom(
  c: AppContext,
  defaults: Pagination = { page: 1, pageSize: 25 },
): Pagination {
  const url = new URL(c.req.url);
  const page = Math.max(
    1,
    Number.parseInt(url.searchParams.get('page') ?? '', 10) || defaults.page,
  );
  const pageSize = Math.min(
    200,
    Math.max(1, Number.parseInt(url.searchParams.get('pageSize') ?? '', 10) || defaults.pageSize),
  );
  return { page, pageSize };
}

export function query(c: AppContext, name: string): string | undefined {
  const value = new URL(c.req.url).searchParams.get(name);
  if (value === null || value === '') return undefined;
  return value;
}

export function queryInt(c: AppContext, name: string): number | undefined {
  const raw = query(c, name);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function clientIp(c: AppContext): string | null {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    null
  );
}

export function userAgent(c: AppContext): string | null {
  return c.req.header('user-agent')?.slice(0, 300) ?? null;
}

/** Guards a route with the authenticated-session + CSRF middleware. */
export { requireAuth, getAuth } from '../security/session';

/** Reusable error for handlers that reach an impossible branch. */
export function invariant(message: string): AppError {
  return new AppError('internal_error', message, 500);
}
