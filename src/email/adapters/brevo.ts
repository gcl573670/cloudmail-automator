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
 * Brevo (formerly Sendinblue) adapter.
 *
 * API reference: https://developers.brevo.com/reference/sendtransacemail
 * Auth: `api-key` header. Response contains `messageId`.
 * Health: `GET /v3/account`.
 */
const BREVO_BASE = 'https://api.brevo.com/v3';

export const brevoAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'brevo',
    name: 'Brevo',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: true,
    supportsBatching: false,
    supportsBulkMarketing: true,
    documentedDailyQuota: null,
    quotaSource: 'user_configured',
    notes: [
      'Free plan allows a limited number of emails per day; configure the local daily limit to match your account tier.',
      'Sender domain must be verified in Brevo before campaigns can be activated.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const body: Record<string, unknown> = {
      sender: { email: message.from.email, name: message.from.name ?? message.from.email },
      to: [{ email: message.to, name: message.toName ?? message.to }],
      subject: message.subject,
      htmlContent: message.html,
      textContent: message.text,
    };
    if (message.replyTo) {
      body.replyTo = { email: message.replyTo };
    }
    if (message.listUnsubscribe) {
      body.headers = { 'List-Unsubscribe': message.listUnsubscribe };
    }
    if (message.tags && message.tags.length > 0) {
      body.tags = message.tags.slice(0, 10);
    }
    if (message.correlationId) {
      body.params = { correlation_id: message.correlationId };
    }

    const outcome = await callProviderApi({
      url: `${BREVO_BASE}/smtp/email`,
      headers: { 'api-key': ctx.credential },
      body,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'brevo',
      requestId: ctx.requestId,
    });

    if (!outcome.ok) {
      return { ok: false, providerSlug: 'brevo', error: outcome.error };
    }

    const messageId =
      (outcome.body as { messageId?: string } | null)?.messageId ??
      (outcome.body as { message_id?: string } | null)?.message_id;

    return { ok: true, providerSlug: 'brevo', messageId };
  },

  async checkHealth(ctx: HealthCheckContext): Promise<HealthResult> {
    const outcome = await callProviderApi({
      url: `${BREVO_BASE}/account`,
      method: 'GET',
      headers: { 'api-key': ctx.credential },
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'brevo',
    });

    if (outcome.ok) {
      const email = (outcome.body as { email?: string } | null)?.email;
      return {
        status: 'healthy',
        detail: email ? `Authenticated as ${email}.` : 'Credentials accepted.',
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
