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
 * Resend adapter.
 *
 * API reference: https://resend.com/docs/api-reference/emails/send-email
 * Auth: `Authorization: Bearer <key>`. Response contains `id`.
 * Health: `GET https://api.resend.com/api-keys` (200 = credentials valid).
 */
const RESEND_BASE = 'https://api.resend.com';

export const resendAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'resend',
    name: 'Resend',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: true,
    supportsBatching: false,
    supportsBulkMarketing: true,
    documentedDailyQuota: null,
    quotaSource: 'user_configured',
    notes: [
      'Free plan daily sending allowance is defined by your Resend account tier; set the local daily limit accordingly.',
      'The sending domain must be verified (DNS records) before any campaign is activated.',
      'Resend requires a confirmed/reachable reply-to address for free accounts.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const body: Record<string, unknown> = {
      from: message.from.name ? `${message.from.name} <${message.from.email}>` : message.from.email,
      to: [message.to],
      subject: message.subject,
      html: message.html,
    };
    if (message.text) {
      body.text = message.text;
    }
    if (message.replyTo) {
      body.reply_to = message.replyTo;
    }
    if (message.listUnsubscribe) {
      body.headers = { 'List-Unsubscribe': message.listUnsubscribe };
    }
    if (message.tags && message.tags.length > 0) {
      body.tags = message.tags.slice(0, 10).map((t) => ({ name: 'campaign', value: t }));
    }

    const outcome = await callProviderApi({
      url: `${RESEND_BASE}/emails`,
      headers: { authorization: `Bearer ${ctx.credential}` },
      body,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'resend',
      requestId: ctx.requestId,
    });

    if (!outcome.ok) {
      return { ok: false, providerSlug: 'resend', error: outcome.error };
    }

    const messageId = (outcome.body as { id?: string } | null)?.id;
    return { ok: true, providerSlug: 'resend', messageId };
  },

  async checkHealth(ctx: HealthCheckContext): Promise<HealthResult> {
    const outcome = await callProviderApi({
      url: `${RESEND_BASE}/api-keys`,
      method: 'GET',
      headers: { authorization: `Bearer ${ctx.credential}` },
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'resend',
    });

    if (outcome.ok) {
      return {
        status: 'healthy',
        detail: 'API key accepted.',
        checkedAt: now(),
      };
    }
    if (outcome.error?.code === 'auth_failed') {
      return {
        status: 'unhealthy',
        detail: outcome.error.message,
        checkedAt: now(),
      };
    }
    return {
      status: 'unknown',
      detail: `Credential probe returned ${outcome.status} (${outcome.error?.code ?? 'unknown'}).`,
      checkedAt: now(),
    };
  },
};
