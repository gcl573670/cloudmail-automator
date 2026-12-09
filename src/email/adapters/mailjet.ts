import { callProviderApi } from './http';
import {
  type HealthCheckContext,
  type HealthResult,
  type OutboundMessage,
  type ProviderAdapter,
  type SendContext,
  type SendResult,
  now,
} from './shared';

/**
 * Mailjet adapter.
 *
 * API reference: https://dev.mailjet.com/email-api/v3-1/send/
 * Auth: HTTP Basic with API key / secret key.
 * Health: `GET /v3/account` (documented account endpoint).
 */
const MAILJET_BASE = 'https://api.mailjet.com';

function authHeader(key: string, secret: string): string {
  const raw = `${key}:${secret}`;
  const bytes = new TextEncoder().encode(raw);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return `Basic ${btoa(binary)}`;
}

export const mailjetAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'mailjet',
    name: 'Mailjet',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: false,
    supportsBatching: true,
    supportsBulkMarketing: true,
    documentedDailyQuota: null,
    quotaSource: 'user_configured',
    notes: [
      'Free plan allowance is defined by your Mailjet account; set the local daily limit to match it.',
      'Mailjet requires a verified sending domain and, for free accounts, confirmed recipients.',
      'Passes both API key and secret key; only the secret is used for authentication.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const headers: Record<string, string> = {
      authorization: authHeader(ctx.credential, ctx.credential2 ?? ''),
    };

    const mail: Record<string, unknown> = {
      From: {
        Email: message.from.email,
        Name: message.from.name ?? message.from.email,
      },
      To: [{ Email: message.to, Name: message.toName ?? message.to }],
      Subject: message.subject,
      HTMLPart: message.html,
    };
    if (message.text) {
      mail.TextPart = message.text;
    }
    if (message.replyTo) {
      mail.ReplyTo = { Email: message.replyTo };
    }
    if (message.listUnsubscribe) {
      mail.Headers = { 'List-Unsubscribe': message.listUnsubscribe };
    }
    if (message.correlationId) {
      mail.CustomID = message.correlationId;
    }

    const outcome = await callProviderApi({
      url: `${MAILJET_BASE}/v3.1/send`,
      headers,
      body: { Messages: [mail] },
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'mailjet',
      requestId: ctx.requestId,
    });

    if (!outcome.ok) {
      return { ok: false, providerSlug: 'mailjet', error: outcome.error };
    }

    const messages = (outcome.body as { Messages?: Array<Record<string, unknown>> } | null)
      ?.Messages;
    const first = messages?.[0];
    if (!first) {
      return {
        ok: false,
        providerSlug: 'mailjet',
        error: {
          code: 'malformed_response',
          message: 'Mailjet returned no message status.',
          permanent: false,
          providerRaw: outcome.body,
        },
      };
    }

    if (String(first.Status).toLowerCase() !== 'success') {
      const errorMessage =
        typeof first.ErrorMessage === 'string'
          ? first.ErrorMessage
          : 'Mailjet reported a failed message.';
      return {
        ok: false,
        providerSlug: 'mailjet',
        error: {
          code: 'rejected',
          message: errorMessage,
          // Invalid recipient / rejected content are not retryable.
          permanent: true,
          providerRaw: outcome.body,
        },
      };
    }

    return {
      ok: true,
      providerSlug: 'mailjet',
      messageId:
        typeof first.MessageID === 'string' ? first.MessageID : String(first.MessageID ?? ''),
    };
  },

  async checkHealth(ctx: HealthCheckContext): Promise<HealthResult> {
    const outcome = await callProviderApi({
      url: `${MAILJET_BASE}/v3/account`,
      method: 'GET',
      headers: { authorization: authHeader(ctx.credential, ctx.credential2 ?? '') },
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'mailjet',
    });

    if (outcome.ok) {
      const status = (outcome.body as { Status?: string } | null)?.Status;
      return {
        status: 'healthy',
        detail: status ? `Account status: ${status}.` : 'Credentials accepted.',
        checkedAt: now(),
      };
    }
    return {
      status: outcome.error?.code === 'auth_failed' ? 'unhealthy' : 'degraded',
      detail: outcome.error?.message ?? 'Account lookup failed.',
      checkedAt: now(),
    };
  },
};
