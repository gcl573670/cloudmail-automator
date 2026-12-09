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
 * SMTP2GO adapter.
 *
 * API reference: https://apidocs.smtp2go.com/ (v3 send/email)
 * Auth: `X-Smtp2go-Api-Key` header (also sent as `api_key` in the body).
 *
 * SMTP2GO does not publish a documented account-status endpoint, so the
 * health check reports `unknown` until the first real send. The dashboard
 * shows that honestly instead of claiming a healthy credential it cannot
 * verify.
 */
const SMTP2GO_BASE = 'https://api.smtp2go.com/v3';

export const smtp2goAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'smtp2go',
    name: 'SMTP2GO',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: false,
    supportsBatching: false,
    supportsBulkMarketing: true,
    documentedDailyQuota: null,
    quotaSource: 'user_configured',
    notes: [
      'Free plan allowance is defined by your SMTP2GO account; set the local daily limit to match it.',
      'Requires a verified sender domain.',
      'Health status stays "unknown" until the first send because no account-status endpoint is documented.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const body: Record<string, unknown> = {
      api_key: ctx.credential,
      to: [message.to],
      from: message.from.name ? `${message.from.name} <${message.from.email}>` : message.from.email,
      subject: message.subject,
      html_body: message.html,
    };
    if (message.text) {
      body.text_body = message.text;
    }
    if (message.replyTo) {
      body.reply_to = message.replyTo;
    }
    if (message.listUnsubscribe) {
      body.custom_headers = [{ name: 'List-Unsubscribe', value: message.listUnsubscribe }];
    }

    const outcome = await callProviderApi({
      url: `${SMTP2GO_BASE}/send/email`,
      headers: {
        'x-smtp2go-api-key': ctx.credential,
      },
      body,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'smtp2go',
      requestId: ctx.requestId,
    });

    if (!outcome.ok) {
      return { ok: false, providerSlug: 'smtp2go', error: outcome.error };
    }

    const data = (outcome.body as { data?: { sent?: unknown[]; failed_id?: string } } | null)?.data;
    if (data?.failed_id) {
      return {
        ok: false,
        providerSlug: 'smtp2go',
        error: {
          code: 'rejected',
          message: `SMTP2GO rejected the message (failed_id ${data.failed_id}).`,
          permanent: true,
          providerRaw: outcome.body,
        },
      };
    }

    const messageId =
      (outcome.body as { request_id?: string } | null)?.request_id ??
      (data?.sent && Array.isArray(data.sent) && data.sent.length > 0
        ? String(data.sent[0])
        : undefined);

    return { ok: true, providerSlug: 'smtp2go', messageId };
  },

  async checkHealth(_ctx: HealthCheckContext): Promise<HealthResult> {
    return {
      status: 'unknown',
      detail:
        'SMTP2GO has no documented account-status endpoint. Credentials are validated on the first send.',
      checkedAt: now(),
    };
  },
};
