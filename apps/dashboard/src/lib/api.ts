/**
 * Typed fetch client for the CloudMail Worker API.
 *
 * - Base path `/api`, cookie session sent via `credentials: 'include'`
 * - CSRF token from `GET /api/auth/me` (also captured from login/setup responses)
 *   is replayed as `x-csrf-token` on every non-GET request
 * - Response envelope `{ ok: true, data }` / `{ ok: false, error: {...} }`
 * - `ok: false` throws a typed {@link ApiError}; any `401` redirects to `#/login`
 */

const BASE = '/api';

export type ApiErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'payload_too_large'
  | 'provider_error'
  | 'quota_exceeded'
  | 'internal_error'
  | 'network_error'
  | 'parse_error';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ApiErrorCode,
    message: string,
    status: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

export const UNAUTHORIZED_EVENT = 'cloudmail:unauthorized';

function statusToCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'payload_too_large';
    case 422:
      return 'validation_failed';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'internal_error' : 'bad_request';
  }
}

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof window.location !== 'undefined';
}

/** Send the user to the login screen unless they are already on login/setup. */
function handleUnauthorized(): void {
  if (!isBrowser()) return;
  try {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
  } catch {
    /* CustomEvent unavailable — ignore */
  }
  const hash = window.location.hash.replace(/^#/, '');
  if (hash.startsWith('/login') || hash.startsWith('/setup')) return;
  window.location.hash = '#/login';
}

export type QueryValue = string | number | boolean | undefined | null;

export function withQuery(path: string, query?: Record<string, QueryValue>): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  if (!qs) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${qs}`;
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const url = BASE + withQuery(path, opts.query);
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  if (method !== 'GET' && csrfToken) {
    headers['x-csrf-token'] = csrfToken;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      credentials: 'include',
      ...(body !== undefined ? { body } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('network_error', 'Could not reach the server. Is the backend running?', 0);
  }

  if (res.status === 401) handleUnauthorized();

  const text = await res.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!payload || typeof payload !== 'object') {
    if (res.ok) {
      throw new ApiError(
        'parse_error',
        `Unexpected response from the server (HTTP ${res.status}).`,
        res.status,
      );
    }
    throw new ApiError(
      statusToCode(res.status),
      res.statusText || `Request failed (HTTP ${res.status}).`,
      res.status,
    );
  }

  const envelope = payload as {
    ok?: boolean;
    data?: Record<string, unknown>;
    error?: { code?: string; message?: string; details?: Record<string, unknown> };
  };

  if (envelope.ok === false) {
    const error = envelope.error;
    throw new ApiError(
      (error?.code as ApiErrorCode) || statusToCode(res.status),
      error?.message || 'The request could not be completed.',
      res.status,
      error?.details,
    );
  }

  if (!res.ok) {
    throw new ApiError(
      statusToCode(res.status),
      `Request failed (HTTP ${res.status}).`,
      res.status,
    );
  }

  const data = envelope.data;
  if (data && typeof data.csrfToken === 'string') {
    csrfToken = data.csrfToken;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, opts?: Omit<RequestOptions, 'body'>): Promise<T> =>
    request<T>('GET', path, opts ?? {}),
  post: <T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'body'>): Promise<T> =>
    request<T>('POST', path, { ...opts, body }),
  patch: <T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'body'>): Promise<T> =>
    request<T>('PATCH', path, { ...opts, body }),
  del: <T>(path: string, body?: unknown, opts?: Omit<RequestOptions, 'body'>): Promise<T> =>
    request<T>('DELETE', path, { ...opts, body }),
};

/** Fetch a plain-text (non-envelope) authenticated resource. */
export async function apiText(
  path: string,
  opts: { query?: Record<string, QueryValue>; signal?: AbortSignal } = {},
): Promise<string> {
  const url = BASE + withQuery(path, opts.query);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch {
    throw new ApiError('network_error', 'Could not reach the server. Is the backend running?', 0);
  }
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    let message = `Request failed (HTTP ${res.status}).`;
    try {
      const payload = (await res.json()) as { error?: { message?: string } };
      if (payload?.error?.message) message = payload.error.message;
    } catch {
      /* not JSON */
    }
    throw new ApiError(statusToCode(res.status), message, res.status);
  }
  return res.text();
}

/** Download an authenticated endpoint (e.g. CSV export) as a file. */
export async function downloadFile(
  path: string,
  opts: { query?: Record<string, QueryValue>; filename: string },
): Promise<void> {
  const text = await apiText(path, { query: opts.query });
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = opts.filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Convert an ApiError into a human readable toast message. */
export function errorMessage(err: unknown, fallback = 'Something went wrong.'): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}
