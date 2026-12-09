/**
 * Microsoft 365 / Outlook adapter.
 *
 * Two transports, chosen per provider via `config.transport`:
 *
 *   * `graph` — Microsoft Graph `POST /users/{mailbox}/sendMail` with an
 *     OAuth 2.0 access token (delegated connection or app-only client
 *     credentials). Tokens are refreshed automatically (src/microsoft/tokens.ts).
 *   * `smtp`  — Exchange Online / Outlook SMTP AUTH submission over
 *     STARTTLS (src/microsoft/smtp.ts), for tenants where SMTP AUTH is
 *     enabled and Graph is not an option.
 *
 * Deliberate policy decisions encoded here:
 *
 *   * `supportsBulkMarketing: false` — Microsoft's acceptable-use policies
 *     cover correspondence, business notifications and personal
 *     communication; they are not a bulk marketing newsletter channel. The
 *     router never selects this provider for `marketing` campaigns.
 *   * `documentedDailyQuota: null` — the three account types publish
 *     different limits (src/microsoft/accountTypes.ts); they are reference
 *     values surfaced by the capacity engine, never assumed capacity.
 *   * Graph/SMTP throttling is honoured (`429` + Retry-After, `4.2.x`,
 *     concurrent-connection limits) instead of being worked around, and
 *     policy/quota enforcement is classified so the dispatcher can hold ALL
 *     Microsoft accounts rather than rotating to another one.
 *   * No message is ever sent without first resolving a valid token or a
 *     successful SMTP AUTH; permission and identity failures are permanent
 *     so a human is asked to fix the configuration.
 */

import {
  classifyHttpFailure,
  classifyNetworkFailure,
  type HealthCheckContext,
  type HealthResult,
  type OutboundMessage,
  type ProviderAdapter,
  type ProviderError,
  type SendContext,
  type SendResult,
} from '../providers/types';
import {
  getMicrosoftAccessToken,
  MicrosoftAuthError,
  type AccessToken,
} from '../../microsoft/tokens';
import { runSmtpAuthCheck, runSmtpSend } from '../../microsoft/smtp';
import { smtpHostFor, type MicrosoftConfig } from '../../microsoft/accountTypes';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

function configOf(ctx: HealthCheckContext | SendContext): MicrosoftConfig {
  return (ctx.config ?? {}) as MicrosoftConfig;
}

/** RFC 2047 encoded-word for non-ASCII header values (subjects, names). */
export function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `=?UTF-8?B?${btoa(binary)}?=`;
}

function authError(error: MicrosoftAuthError): ProviderError {
  return {
    code: 'auth_failed',
    message: error.message,
    permanent: true,
    providerRaw: { kind: error.kind },
  };
}

// ---------------------------------------------------------------------------
// Graph transport
// ---------------------------------------------------------------------------

interface GraphErrorBody {
  error?: { code?: string; message?: string };
}

function classifyGraphFailure(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
): ProviderError {
  const graphError = (body as GraphErrorBody | null)?.error;
  const providerCode = graphError?.code ?? '';
  const providerMessage = graphError?.message ?? '';

  if (status === 401) {
    return {
      code: 'auth_failed',
      message:
        'Microsoft Graph rejected the access token after a forced refresh. ' +
        'Reconnect the Microsoft account (or check the app registration credentials).',
      permanent: true,
      status,
      providerRaw: body,
    };
  }

  // Quota must be checked BEFORE the 403 branch: Microsoft reports sending
  // quota problems as 403 with `QuotaExceeded`, and a quota window is a
  // temporary capacity issue, not a missing permission.
  if (/quota/i.test(providerCode) || /quota/i.test(providerMessage)) {
    return {
      code: 'quota_exceeded',
      message:
        `Microsoft reported a sending quota problem (${providerCode || status}: ${providerMessage})`.slice(
          0,
          400,
        ),
      permanent: false,
      retryAfterMs: 15 * 60_000,
      status,
      providerRaw: body,
    };
  }

  if (status === 403) {
    return {
      code: 'auth_failed',
      message:
        `Graph denied the send permission (${providerCode || 'ErrorAccessDenied'}: ${providerMessage || 'no detail'})`.slice(
          0,
          400,
        ) +
        '. Grant the Mail.Send permission (delegated, or Application with admin consent for app-only) and re-run verification.',
      permanent: true,
      status,
      providerRaw: body,
    };
  }

  if (status === 429) {
    const retryAfterMs = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) * 1000 : NaN;
    return {
      code: 'rate_limited',
      message:
        `Microsoft Graph throttled the request (${providerMessage || '429'}). ` +
        'Graph allows about 10,000 requests per 10 minutes per app and mailbox; honour the Retry-After header.',
      permanent: false,
      retryAfterMs: Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 60_000,
      status,
      providerRaw: body,
    };
  }

  if (status === 400 && /recipient/i.test(providerCode + providerMessage)) {
    return {
      code: 'invalid_recipients',
      message: `Microsoft rejected the recipient address (${providerMessage || providerCode}).`,
      permanent: true,
      status,
      providerRaw: body,
    };
  }

  return classifyHttpFailure(status, body, retryAfterHeader, 'microsoft');
}

async function graphRequest(
  ctx: SendContext,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown; retryAfter: string | null }> {
  const doFetch = ctx.fetchImpl ?? fetch;
  const response = await doFetch(url, init);
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
  }
  return { status: response.status, body, retryAfter: response.headers.get('retry-after') };
}

async function resolveToken(
  ctx: SendContext,
  config: MicrosoftConfig,
  force = false,
): Promise<AccessToken> {
  if (!ctx.env || !ctx.providerId) {
    throw new MicrosoftAuthError(
      'credentials_missing',
      'Microsoft Graph sending is not available in this runtime context (missing environment).',
    );
  }
  return getMicrosoftAccessToken(ctx.env, ctx.providerId, config, ctx.fetchImpl, { force });
}

function buildGraphMessage(message: OutboundMessage): Record<string, unknown> {
  const graphMessage: Record<string, unknown> = {
    subject: message.subject,
    body: { contentType: 'HTML', content: message.html },
    toRecipients: [{ emailAddress: { address: message.to, name: message.toName ?? message.to } }],
  };
  if (message.replyTo) {
    graphMessage.replyTo = [{ emailAddress: { address: message.replyTo } }];
  }

  const headers: { name: string; value: string }[] = [];
  if (message.listUnsubscribe) {
    headers.push({ name: 'List-Unsubscribe', value: message.listUnsubscribe });
    if (message.listUnsubscribe.includes('https://')) {
      headers.push({ name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' });
    }
  }
  if (message.correlationId) {
    headers.push({ name: 'X-Correlation-Id', value: message.correlationId });
  }
  if (headers.length > 0) {
    graphMessage.internetMessageHeaders = headers;
  }
  return graphMessage;
}

async function sendViaGraph(
  message: OutboundMessage,
  ctx: SendContext,
  config: MicrosoftConfig,
): Promise<SendResult> {
  const mailbox = config.mailbox?.trim() || (await safeHint(ctx, config));
  if (!mailbox) {
    return {
      ok: false,
      providerSlug: 'microsoft',
      error: {
        code: 'config',
        message: 'No mailbox is configured for the Microsoft provider (config.mailbox).',
        permanent: true,
      },
    };
  }

  let token: AccessToken;
  try {
    token = await resolveToken(ctx, config);
  } catch (err) {
    if (err instanceof MicrosoftAuthError) {
      return { ok: false, providerSlug: 'microsoft', error: authError(err) };
    }
    return {
      ok: false,
      providerSlug: 'microsoft',
      error: classifyNetworkFailure(err, 'microsoft'),
    };
  }

  const url = `${GRAPH_BASE}/users/${encodeURIComponent(mailbox)}/sendMail`;
  const payload = JSON.stringify({
    message: buildGraphMessage(message),
    saveToSentItems: false,
  });

  const attempt = async (accessToken: string) =>
    graphRequest(ctx, url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: payload,
    });

  let response: Awaited<ReturnType<typeof attempt>>;
  try {
    response = await attempt(token.token);

    if (response.status === 401) {
      // Token expired or was revoked server-side: refresh once and retry.
      const refreshed = await resolveToken(ctx, config, true);
      response = await attempt(refreshed.token);
    }
  } catch (err) {
    if (err instanceof MicrosoftAuthError) {
      return { ok: false, providerSlug: 'microsoft', error: authError(err) };
    }
    return {
      ok: false,
      providerSlug: 'microsoft',
      error: classifyNetworkFailure(err, 'microsoft'),
    };
  }

  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      providerSlug: 'microsoft',
      error: classifyGraphFailure(response.status, response.body, response.retryAfter),
    };
  }

  return { ok: true, providerSlug: 'microsoft' };
}

async function safeHint(ctx: SendContext, config: MicrosoftConfig): Promise<string | null> {
  try {
    const token = await resolveToken(ctx, config);
    return token.accountHint;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// SMTP transport
// ---------------------------------------------------------------------------

function smtpHeaders(message: OutboundMessage): string[] {
  const from = message.from.name
    ? `${encodeHeaderValue(message.from.name)} <${message.from.email}>`
    : `<${message.from.email}>`;
  const headers = [
    `From: ${from}`,
    `To: ${encodeHeaderValue(message.toName ?? message.to)} <${message.to}>`,
    `Subject: ${encodeHeaderValue(message.subject)}`,
    'MIME-Version: 1.0',
  ];
  if (message.replyTo) headers.push(`Reply-To: ${message.replyTo}`);
  if (message.listUnsubscribe) {
    headers.push(`List-Unsubscribe: ${message.listUnsubscribe}`);
    if (message.listUnsubscribe.includes('https://')) {
      headers.push('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    }
  }
  if (message.correlationId) headers.push(`X-Correlation-Id: ${message.correlationId}`);
  return headers;
}

function mimeStructure(message: OutboundMessage): {
  contentType: string;
  body: string;
} {
  if (!message.text || message.text.trim().length === 0) {
    return { contentType: 'text/html; charset=utf-8', body: message.html };
  }
  const boundary = 'cm-boundary';
  return {
    contentType: `multipart/alternative; boundary="${boundary}"`,
    body: [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      message.text,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      message.html,
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  };
}

async function sendViaSmtp(
  message: OutboundMessage,
  ctx: SendContext,
  config: MicrosoftConfig,
): Promise<SendResult> {
  const username = ctx.credential;
  const password = ctx.credential2;
  if (!password) {
    return {
      ok: false,
      providerSlug: 'microsoft',
      error: {
        code: 'config',
        message:
          'SMTP transport requires the MS_SMTP_USERNAME and MS_SMTP_PASSWORD Worker secrets.',
        permanent: true,
      },
    };
  }

  const mime = mimeStructure(message);
  const outcome = await runSmtpSend({
    host: smtpHostFor(config.accountType),
    username,
    password,
    from: config.fromAddress?.trim() || message.from.email,
    to: [message.to],
    headers: [...smtpHeaders(message), `Content-Type: ${mime.contentType}`],
    body: mime.body,
    sessionFactory: ctx.smtpFactory,
  });

  if (!outcome.ok) {
    return { ok: false, providerSlug: 'microsoft', error: outcome.error };
  }
  return { ok: true, providerSlug: 'microsoft', messageId: outcome.messageId ?? undefined };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const microsoftAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'microsoft',
    name: 'Microsoft 365 / Outlook',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: false,
    supportsBatching: false,
    // Microsoft's acceptable-use policies cover correspondence and business
    // notifications — not bulk marketing newsletters. The router excludes
    // this provider from `marketing` campaigns; use a bulk-capable provider.
    supportsBulkMarketing: false,
    // The three account types publish different limits; they are surfaced as
    // configurable reference values by the capacity engine, never as quota.
    documentedDailyQuota: null,
    quotaSource: 'none',
    notes: [
      'Three account types with different documented limits: Outlook.com free (unpublished), Microsoft 365 Personal (5,000 recipients/day), Exchange Online (10,000 recipients/day per mailbox, 30 messages/minute). Reference values only — set a local daily limit to count this provider.',
      'Marketing newsletters are never routed through Microsoft 365; only authorized correspondence and business notifications are.',
      'Microsoft accounts are never rotated to continue past a limit or an enforcement hold: when Microsoft stops a send, all Microsoft providers pause for the hold window.',
      'OAuth tokens are stored encrypted in D1 and refreshed automatically; SMTP AUTH requires the mailbox/tenant setting to be enabled.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const config = configOf(ctx);
    if (config.transport === 'smtp') {
      return sendViaSmtp(message, ctx, config);
    }
    return sendViaGraph(message, ctx, config);
  },

  async checkHealth(ctx: HealthCheckContext): Promise<HealthResult> {
    const config = configOf(ctx);
    const checkedAt = new Date().toISOString();

    if (config.transport === 'smtp') {
      const password = ctx.credential2;
      if (!password) {
        return {
          status: 'disabled',
          detail: 'SMTP transport needs the MS_SMTP_USERNAME and MS_SMTP_PASSWORD secrets.',
          checkedAt,
        };
      }
      const result = await runSmtpAuthCheck({
        host: smtpHostFor(config.accountType),
        username: ctx.credential,
        password,
        sessionFactory: ctx.smtpFactory,
      });
      return {
        status: result.ok ? 'healthy' : 'unhealthy',
        detail: result.detail,
        checkedAt,
      };
    }

    // --- Graph ------------------------------------------------------------
    let token: AccessToken;
    try {
      if (!ctx.env || !ctx.providerId) {
        return {
          status: 'unknown',
          detail: 'Microsoft Graph check needs the provider environment context.',
          checkedAt,
        };
      }
      token = await getMicrosoftAccessToken(ctx.env, ctx.providerId, config, ctx.fetchImpl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'unhealthy', detail: message, checkedAt };
    }

    const appOnly = config.authMode === 'app';
    const url = appOnly
      ? `${GRAPH_BASE}/organization?$select=id,displayName`
      : `${GRAPH_BASE}/me?$select=mail,userPrincipalName`;

    try {
      const response = await (ctx.fetchImpl ?? fetch)(url, {
        headers: { authorization: `Bearer ${token.token}`, accept: 'application/json' },
      });
      if (response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          displayName?: string;
          mail?: string;
          userPrincipalName?: string;
        };
        const identity =
          body.userPrincipalName ?? body.mail ?? body.displayName ?? config.mailbox ?? 'account';
        return {
          status: 'healthy',
          detail: appOnly
            ? `App-only credentials accepted for tenant "${identity}".`
            : `Authenticated as ${identity}.`,
          checkedAt,
        };
      }
      const errorBody = (await response.json().catch(() => ({}))) as GraphErrorBody;
      const classified = classifyGraphFailure(response.status, errorBody, null);
      return {
        status: response.status === 429 || response.status >= 500 ? 'degraded' : 'unhealthy',
        detail: classified.message,
        checkedAt,
      };
    } catch (err) {
      const classified = classifyNetworkFailure(err, 'microsoft');
      return { status: 'degraded', detail: classified.message, checkedAt };
    }
  },
};
