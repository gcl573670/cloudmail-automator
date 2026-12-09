/**
 * Common contract every email provider adapter implements.
 *
 * Adapters are deliberately small: they translate a provider-neutral message
 * into one HTTP call, normalise the response, and classify failures as either
 * *permanent* (never retry) or *temporary* (retry with exponential backoff).
 * Quota information is always reported with its provenance so the capacity
 * engine can distinguish "provider told us" from "we configured".
 */

import type { Env } from '../../env';

/**
 * What the message is for. Providers can refuse bulk marketing (Microsoft 365
 * does: its acceptable-use policy is for correspondence and notifications,
 * not newsletters), so the router needs to know before it picks a provider.
 *
 * Defaults to the conservative value (`marketing`) everywhere: a message
 * whose purpose is unknown never reaches a provider that forbids marketing.
 */
export type MessagePurpose = 'transactional' | 'marketing';

export interface OutboundMessage {
  to: string;
  toName?: string;
  from: { email: string; name?: string };
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** RFC 2369 one-click unsubscribe header value. */
  listUnsubscribe?: string;
  /** Free-form provider tags (campaign id, etc.) when supported. */
  tags?: string[];
  /** Provider-neutral correlation id echoed back where supported. */
  correlationId?: string;
}

export interface ProviderError {
  /** Normalised machine code, e.g. `rate_limited`, `invalid_sender`, `auth`. */
  code: string;
  message: string;
  /** `true` = do not retry (bad address, auth failure, rejected content). */
  permanent: boolean;
  /** Suggested wait before retrying a temporary failure. */
  retryAfterMs?: number;
  status?: number;
  providerRaw?: unknown;
}

export interface SendResult {
  ok: boolean;
  providerSlug: string;
  messageId?: string;
  error?: ProviderError;
  durationMs?: number;
}

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | 'disabled';

export interface HealthResult {
  status: HealthStatus;
  detail: string;
  checkedAt: string;
}

export type QuotaSource = 'provider_reported' | 'documented' | 'user_configured' | 'none';

export interface ProviderCapabilities {
  slug: string;
  name: string;
  supportsHtml: boolean;
  supportsPlainText: boolean;
  supportsListUnsubscribe: boolean;
  supportsTags: boolean;
  supportsBatching: boolean;
  /**
   * `false` when the provider's acceptable-use policy does not permit bulk
   * marketing sends (Microsoft 365). The router excludes such providers from
   * campaigns whose purpose is `marketing` — newsletters go to providers that
   * explicitly support bulk marketing email.
   */
  supportsBulkMarketing?: boolean;
  /**
   * Published free-plan daily sending limit from the provider's official
   * documentation, when one exists. `null` means "not published / unknown" —
   * the system must then rely on configured local safety limits only.
   */
  documentedDailyQuota: number | null;
  quotaSource: QuotaSource;
  /** Human readable notes shown in the dashboard. */
  notes: string[];
}

export interface HealthCheckContext {
  /** API credentials resolved from Cloudflare Worker secrets. */
  credential: string;
  credential2?: string;
  region?: string;
  fetchImpl?: typeof fetch;
  config?: Record<string, unknown>;
  /**
   * Runtime environment. Only needed by adapters that must read or write
   * runtime state (Microsoft stores/refreshes OAuth tokens in D1).
   */
  env?: Env;
  /** Provider row id (Microsoft uses it as the OAuth token storage key). */
  providerId?: string;
  /**
   * Test seam: replaces the `cloudflare:sockets` SMTP session factory so the
   * SMTP transport can be exercised without opening a socket.
   */
  smtpFactory?: () => Promise<SmtpSessionLike>;
}

/** Structural type of an SMTP session (see src/microsoft/smtp.ts). */
export interface SmtpSessionLike {
  readLine(): Promise<string>;
  write(data: string): Promise<void>;
  startTls(): Promise<void>;
  close(): Promise<void>;
}

export interface SendContext extends HealthCheckContext {
  /** Used to measure request duration and to correlate logs. */
  requestId?: string;
}

export interface QuotaReport {
  /** Limit reported by the provider API itself (rarely available). */
  reportedDailyLimit: number | null;
  usedToday: number;
  source: QuotaSource;
}

export interface ProviderAdapter {
  readonly capabilities: ProviderCapabilities;
  send(message: OutboundMessage, ctx: SendContext): Promise<SendResult>;
  checkHealth(ctx: HealthCheckContext): Promise<HealthResult>;
  /** Optional: only implemented by providers that expose quota endpoints. */
  getQuota?(ctx: SendContext): Promise<QuotaReport>;
}

/** Normalises HTTP failures shared by all JSON-API providers. */
export function classifyHttpFailure(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
  providerSlug: string,
): ProviderError {
  const rawMessage = extractMessage(body);
  const retryAfterMs = parseRetryAfter(retryAfterHeader);

  if (status === 429) {
    return {
      code: 'rate_limited',
      message: rawMessage ?? `${providerSlug} rate limit reached.`,
      permanent: false,
      retryAfterMs: retryAfterMs ?? 60_000,
      status,
      providerRaw: body,
    };
  }

  if (status === 401 || status === 403) {
    return {
      code: 'auth_failed',
      message:
        rawMessage ?? `${providerSlug} rejected the API credentials. Check the configured secret.`,
      permanent: true,
      status,
      providerRaw: body,
    };
  }

  if (status === 413 || status === 402) {
    return {
      code: 'rejected',
      message: rawMessage ?? `${providerSlug} rejected the request payload.`,
      permanent: true,
      status,
      providerRaw: body,
    };
  }

  if (status >= 500) {
    return {
      code: 'provider_unavailable',
      message: rawMessage ?? `${providerSlug} is temporarily unavailable (${status}).`,
      permanent: false,
      retryAfterMs: retryAfterMs ?? 30_000,
      status,
      providerRaw: body,
    };
  }

  if (status >= 400) {
    // 4xx other than the above: treat address/content problems as permanent,
    // but keep throttling-adjacent codes retryable.
    const permanent = ![408, 409, 425].includes(status);
    return {
      code: status === 400 ? 'invalid_request' : 'rejected',
      message: rawMessage ?? `${providerSlug} rejected the request (${status}).`,
      permanent,
      retryAfterMs: permanent ? undefined : 60_000,
      status,
      providerRaw: body,
    };
  }

  return {
    code: 'unknown',
    message: `${providerSlug} returned an unexpected status ${status}.`,
    permanent: false,
    retryAfterMs: 30_000,
    status,
    providerRaw: body,
  };
}

export function classifyNetworkFailure(err: unknown, providerSlug: string): ProviderError {
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: 'network_error',
    message: `Could not reach ${providerSlug}: ${message}`,
    permanent: false,
    retryAfterMs: 15_000,
  };
}

function extractMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const obj = body as Record<string, unknown>;
  for (const key of ['message', 'error', 'detail', 'errorMessage', 'code']) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.slice(0, 500);
    }
    if (value && typeof value === 'object') {
      const nested = extractMessage(value);
      if (nested) return nested;
    }
  }
  if (Array.isArray(obj['messages'])) {
    const first = obj['messages'][0];
    if (typeof first === 'string') return first.slice(0, 500);
    if (first && typeof first === 'object') return extractMessage(first);
  }
  return undefined;
}

export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number.parseInt(header, 10);
  if (Number.isFinite(seconds)) {
    return Math.max(1000, seconds * 1000);
  }
  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.max(1000, date - Date.now());
  }
  return undefined;
}

export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text.slice(0, 500) };
  }
}
