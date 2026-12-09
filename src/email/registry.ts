import type { ProviderAdapter } from './providers/types';
import { brevoAdapter } from './adapters/brevo';
import { resendAdapter } from './adapters/resend';
import { mailjetAdapter } from './adapters/mailjet';
import { smtp2goAdapter } from './adapters/smtp2go';
import { sesAdapter } from './adapters/ses';

export type { ProviderAdapter } from './providers/types';

/** Registry of every adapter the platform knows how to speak to. */
const ADAPTERS: Record<string, ProviderAdapter> = {
  brevo: brevoAdapter,
  resend: resendAdapter,
  mailjet: mailjetAdapter,
  smtp2go: smtp2goAdapter,
  ses: sesAdapter,
};

export function getAdapter(slug: string): ProviderAdapter | null {
  return ADAPTERS[slug] ?? null;
}

export function allAdapters(): ProviderAdapter[] {
  return Object.values(ADAPTERS);
}

export function adapterSlugs(): string[] {
  return Object.keys(ADAPTERS);
}

/**
 * Which Worker secret(s) hold the credentials for a provider.
 * Order matters: `credential` first, `credential2` second.
 */
export const PROVIDER_SECRETS: Record<string, string[]> = {
  brevo: ['BREVO_API_KEY'],
  resend: ['RESEND_API_KEY'],
  mailjet: ['MAILJET_API_KEY', 'MAILJET_SECRET_KEY'],
  smtp2go: ['SMTP2GO_API_KEY'],
  ses: ['AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY'],
};

/** Which Webhook secret verifies provider callbacks (if any). */
export const WEBHOOK_SECRETS: Record<string, string> = {
  brevo: 'BREVO_WEBHOOK_SECRET',
  mailjet: 'MAILJET_WEBHOOK_SECRET',
};
