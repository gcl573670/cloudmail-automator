import { callProviderApi } from './http';
import { signAwsV4 } from './sigv4';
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
 * Amazon SES (v2 API) adapter — optional, paid provider.
 *
 * API reference: https://docs.aws.amazon.com/ses/latest/APIReference/API_SendEmail.html
 * Auth: AWS Signature Version 4 (implemented in `sigv4.ts`, no SDK).
 *
 * SES is only usable with an AWS account in an account/sandbox state that has
 * production access for the target recipients. This adapter is implemented and
 * testable, but enabling it requires manual AWS setup — see docs/PROVIDERS.md.
 */
const SES_SEND_PATH = '/v2/email/outbound-emails';
const SES_ACCOUNT_PATH = '/v2/email/account';

function endpoint(region: string): string {
  return `https://email.${region}.amazonaws.com`;
}

function requireRegion(ctx: HealthCheckContext | SendContext): string {
  const region = (ctx.region ?? ctx.config?.['region'] ?? 'us-east-1') as string;
  return region || 'us-east-1';
}

export const sesAdapter: ProviderAdapter = {
  capabilities: {
    slug: 'ses',
    name: 'Amazon SES',
    supportsHtml: true,
    supportsPlainText: true,
    supportsListUnsubscribe: true,
    supportsTags: false,
    supportsBatching: false,
    supportsBulkMarketing: true,
    documentedDailyQuota: null,
    quotaSource: 'provider_reported',
    notes: [
      'Paid provider. SES exposes account-level sending quotas via the GetAccount API, reported as provider_reported quota.',
      'Requires an AWS access key with ses:SendEmail and ses:GetAccount permissions.',
      'New SES accounts start in the sandbox: only verified identities and verified recipients can be emailed.',
    ],
  },

  async send(message: OutboundMessage, ctx: SendContext): Promise<SendResult> {
    const region = requireRegion(ctx);
    const url = `${endpoint(region)}${SES_SEND_PATH}`;

    const payload: Record<string, unknown> = {
      FromEmailAddress: message.from.name
        ? `${message.from.name} <${message.from.email}>`
        : message.from.email,
      Destination: { ToAddresses: [message.to] },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Html: { Data: message.html, Charset: 'UTF-8' },
            Text: { Data: message.text, Charset: 'UTF-8' },
          },
        },
      },
    };
    if (message.replyTo) {
      payload.ReplyToAddresses = [message.replyTo];
    }
    if (message.listUnsubscribe) {
      payload.ListUnsubscribeOptions = {
        ListUnsubscribePreference: 'OPT_IN',
      };
    }
    if (message.correlationId) {
      payload.EmailTags = [{ Name: 'correlation_id', Value: message.correlationId.slice(0, 256) }];
    }

    const body = JSON.stringify(payload);
    const host = `email.${region}.amazonaws.com`;
    const signed = await signAwsV4({
      method: 'POST',
      path: SES_SEND_PATH,
      headers: { host, 'content-type': 'application/json' },
      body,
      accessKeyId: ctx.credential,
      secretAccessKey: ctx.credential2 ?? '',
      region,
      service: 'email',
    });

    const outcome = await callProviderApi({
      url,
      headers: signed.headers,
      body: JSON.parse(body) as unknown,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'ses',
      requestId: ctx.requestId,
    });

    if (!outcome.ok) {
      return { ok: false, providerSlug: 'ses', error: outcome.error };
    }

    const messageId = (outcome.body as { MessageId?: string } | null)?.MessageId;
    if (!messageId) {
      return {
        ok: false,
        providerSlug: 'ses',
        error: {
          code: 'malformed_response',
          message: 'SES returned no MessageId.',
          permanent: false,
          providerRaw: outcome.body,
        },
      };
    }
    return { ok: true, providerSlug: 'ses', messageId };
  },

  async checkHealth(ctx: HealthCheckContext): Promise<HealthResult> {
    const region = requireRegion(ctx);
    const url = `${endpoint(region)}${SES_ACCOUNT_PATH}`;
    const signed = await signAwsV4({
      method: 'GET',
      path: SES_ACCOUNT_PATH,
      headers: { host: `email.${region}.amazonaws.com` },
      body: '',
      accessKeyId: ctx.credential,
      secretAccessKey: ctx.credential2 ?? '',
      region,
      service: 'email',
    });

    const outcome = await callProviderApi({
      url,
      method: 'GET',
      headers: signed.headers,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'ses',
    });

    if (outcome.ok) {
      const account = outcome.body as {
        ProductionAccessEnabled?: boolean;
        AccountStatus?: string;
      } | null;
      const sandbox = account?.ProductionAccessEnabled === false;
      return {
        status: sandbox ? 'degraded' : 'healthy',
        detail: sandbox
          ? 'Credentials valid, but the SES account is still in sandbox mode (only verified recipients can be emailed).'
          : 'Credentials valid and production access enabled.',
        checkedAt: now(),
      };
    }
    return {
      status: outcome.error?.code === 'auth_failed' ? 'unhealthy' : 'degraded',
      detail: outcome.error?.message ?? 'SES account lookup failed.',
      checkedAt: now(),
    };
  },

  async getQuota(ctx: SendContext): Promise<{
    reportedDailyLimit: number | null;
    usedToday: number;
    source: 'provider_reported' | 'documented' | 'user_configured' | 'none';
  }> {
    const region = requireRegion(ctx);
    const path = '/v2/email/account';
    const signed = await signAwsV4({
      method: 'GET',
      path,
      headers: { host: `email.${region}.amazonaws.com` },
      body: '',
      accessKeyId: ctx.credential,
      secretAccessKey: ctx.credential2 ?? '',
      region,
      service: 'email',
    });

    const outcome = await callProviderApi({
      url: `${endpoint(region)}${path}`,
      method: 'GET',
      headers: signed.headers,
      fetchImpl: ctx.fetchImpl,
      providerSlug: 'ses',
    });

    if (!outcome.ok) {
      return { reportedDailyLimit: null, usedToday: 0, source: 'none' };
    }

    const quota = (
      outcome.body as {
        SendingQuota?: { DailySendQuota?: number; SentLast24Hours?: number };
      } | null
    )?.SendingQuota;

    if (!quota || typeof quota.DailySendQuota !== 'number') {
      return { reportedDailyLimit: null, usedToday: 0, source: 'none' };
    }

    return {
      reportedDailyLimit: quota.DailySendQuota,
      usedToday: quota.SentLast24Hours ?? 0,
      source: 'provider_reported',
    };
  },
};
