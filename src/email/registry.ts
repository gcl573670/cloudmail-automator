import type { ProviderAdapter } from './providers/types';
import { brevoAdapter } from './adapters/brevo';
import { resendAdapter } from './adapters/resend';
import { mailjetAdapter } from './adapters/mailjet';
import { smtp2goAdapter } from './adapters/smtp2go';
import { sesAdapter } from './adapters/ses';
import { microsoftAdapter } from './adapters/microsoft';

export type { ProviderAdapter } from './providers/types';

/** Registry of every adapter the platform knows how to speak to. */
const ADAPTERS: Record<string, ProviderAdapter> = {
  brevo: brevoAdapter,
  resend: resendAdapter,
  mailjet: mailjetAdapter,
  smtp2go: smtp2goAdapter,
  ses: sesAdapter,
  microsoft: microsoftAdapter,
};

/** The Microsoft provider slug (single row, transport chosen in config). */
export const MICROSOFT_SLUG = 'microsoft';

export function isMicrosoftSlug(slug: string): boolean {
  return slug === MICROSOFT_SLUG;
}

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
 *
 * Microsoft is transport-dependent (Graph needs an Entra app registration,
 * SMTP needs mailbox credentials) — use {@link secretsForProvider}, which
 * reads the provider config, for anything that must be accurate at runtime.
 */
export const PROVIDER_SECRETS: Record<string, string[]> = {
  brevo: ['BREVO_API_KEY'],
  resend: ['RESEND_API_KEY'],
  mailjet: ['MAILJET_API_KEY', 'MAILJET_SECRET_KEY'],
  smtp2go: ['SMTP2GO_API_KEY'],
  ses: ['AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY'],
  microsoft: ['MS_CLIENT_ID', 'MS_CLIENT_SECRET'],
};

/**
 * Resolves the secret names a provider actually needs, taking its
 * configuration into account (Microsoft: Graph vs SMTP transport).
 */
export function secretsForProvider(
  slug: string,
  config?: Record<string, unknown> | null,
): string[] {
  if (isMicrosoftSlug(slug)) {
    return config?.transport === 'smtp'
      ? ['MS_SMTP_USERNAME', 'MS_SMTP_PASSWORD']
      : (PROVIDER_SECRETS[MICROSOFT_SLUG] ?? []);
  }
  return PROVIDER_SECRETS[slug] ?? [];
}

/** Which Webhook secret verifies provider callbacks (if any). */
export const WEBHOOK_SECRETS: Record<string, string> = {
  brevo: 'BREVO_WEBHOOK_SECRET',
  mailjet: 'MAILJET_WEBHOOK_SECRET',
};
