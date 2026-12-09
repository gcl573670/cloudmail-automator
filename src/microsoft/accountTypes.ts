/**
 * Microsoft account types and their documented reference limits.
 *
 * The three Microsoft account families are NOT interchangeable:
 *
 *   * `outlook_personal`  — free Outlook.com / Hotmail / Live consumer account.
 *   * `m365_personal`     — Outlook.com consumer account with a Microsoft 365
 *                           Personal / Family subscription.
 *   * `m365_business`     — work or school account on Exchange Online
 *                           (Microsoft 365 Business / Enterprise, standalone
 *                           Exchange Online plans).
 *
 * Each family publishes different limits through different documents, and
 * Microsoft changes them over time. The numbers below are therefore
 * **configurable reference limits**, never capacity:
 *
 *   * they are surfaced in the capacity report for context only,
 *   * they never add to `verifiedCapacity` (a local `dailyLimit` is still the
 *     only thing that makes a provider count),
 *   * operators can override any figure per provider via
 *     `config.referenceLimits` when Microsoft updates its documentation.
 *
 * Sources (checked 2026-12):
 *   - Exchange Online limits (recipient rate limit 10,000/day, 30 msgs/min,
 *     500 recipients/message default, TERRL tenant-wide external cap):
 *     https://learn.microsoft.com/office365/servicedescriptions/exchange-online-service-description/exchange-online-limits
 *   - Sending limits in Outlook.com (5,000 daily recipients, 500/message,
 *     1,000 non-relationship recipients for Microsoft 365 subscribers;
 *     lower and unpublished for free accounts):
 *     https://support.microsoft.com/outlook/sending-limits-in-outlook-com
 *   - Graph throttling (10,000 requests / 10 minutes per app and mailbox,
 *     4 concurrent requests, 429 + Retry-After) and SMTP AUTH throttling
 *     (3 concurrent connections, 30 messages/minute, 554 5.2.0 on quota):
 *     https://learn.microsoft.com/graph/throttling
 */

export type MicrosoftAccountType = 'outlook_personal' | 'm365_personal' | 'm365_business';

export const MICROSOFT_ACCOUNT_TYPES: readonly MicrosoftAccountType[] = [
  'outlook_personal',
  'm365_personal',
  'm365_business',
] as const;

export interface MicrosoftReferenceLimits {
  accountType: MicrosoftAccountType;
  label: string;
  /**
   * Documented recipients per day (rolling 24h where Microsoft says so).
   * `null` = Microsoft does not publish a figure for this account type.
   * This is a reference value only — never added to verified capacity.
   */
  dailyRecipients: number | null;
  recipientsPerMessage: number | null;
  messagesPerMinute: number | null;
  /**
   * Documented cap on recipients Microsoft has never seen before
   * ("non-relationship recipients"), when one exists.
   */
  nonRelationshipDailyRecipients: number | null;
  /** True when a tenant-wide external recipient cap also applies. */
  tenantWideExternalLimit: boolean;
  /** Human-readable provenance shown in the dashboard. */
  source: string;
  notes: string[];
}

export const MICROSOFT_REFERENCE_LIMITS: Record<MicrosoftAccountType, MicrosoftReferenceLimits> = {
  outlook_personal: {
    accountType: 'outlook_personal',
    label: 'Outlook.com (free personal account)',
    // Microsoft publishes no figure for free accounts: limits are lower than
    // the subscriber numbers and vary with account history/reputation.
    dailyRecipients: null,
    recipientsPerMessage: null,
    messagesPerMinute: null,
    nonRelationshipDailyRecipients: null,
    tenantWideExternalLimit: false,
    source:
      'Microsoft Support — "Sending limits in Outlook.com" (free accounts: lower, unpublished)',
    notes: [
      'Microsoft does not publish a daily limit for free Outlook.com accounts; new accounts start with a temporary lower quota.',
      'Free personal accounts are not appropriate for business or bulk correspondence.',
    ],
  },
  m365_personal: {
    accountType: 'm365_personal',
    label: 'Microsoft 365 Personal / Family (Outlook.com with subscription)',
    dailyRecipients: 5_000,
    recipientsPerMessage: 500,
    messagesPerMinute: null,
    nonRelationshipDailyRecipients: 1_000,
    tenantWideExternalLimit: false,
    source: 'Microsoft Support — "Sending limits in Outlook.com" (Microsoft 365 subscribers)',
    notes: [
      'Limits may vary with usage history and are lower for non-subscribers.',
      'The 1,000/day "non-relationship recipients" cap applies to addresses you have never emailed before.',
    ],
  },
  m365_business: {
    accountType: 'm365_business',
    label: 'Microsoft 365 Business / Exchange Online (work or school)',
    dailyRecipients: 10_000,
    recipientsPerMessage: 500,
    messagesPerMinute: 30,
    nonRelationshipDailyRecipients: null,
    tenantWideExternalLimit: true,
    source: 'Microsoft Learn — "Exchange Online limits" (recipient rate limit, message rate limit)',
    notes: [
      'The 10,000 recipient/day limit is a rolling 24-hour window per mailbox and cannot be increased.',
      'A tenant-wide external recipient rate limit (TERRL) also applies to the whole organization and scales with licence count; new tenants start at 10% of it.',
      '500 recipients per message is the default; an admin can raise it to at most 1,000.',
      'Microsoft states Exchange Online is not suited to bulk mailing and recommends a dedicated bulk email service for newsletters.',
    ],
  },
};

/** Per-provider overrides stored in `config.referenceLimits`. */
export interface MicrosoftReferenceOverrides {
  dailyRecipients?: number;
  recipientsPerMessage?: number;
  messagesPerMinute?: number;
  nonRelationshipDailyRecipients?: number;
}

/**
 * Resolves the effective reference limits for a provider, applying any
 * operator overrides. Overrides change what is *displayed* — they never
 * change verified capacity.
 */
export function referenceLimitsFor(
  accountType: MicrosoftAccountType | null | undefined,
  overrides?: MicrosoftReferenceOverrides | null,
): MicrosoftReferenceLimits | null {
  if (!accountType || !(accountType in MICROSOFT_REFERENCE_LIMITS)) {
    return null;
  }
  const base = MICROSOFT_REFERENCE_LIMITS[accountType];
  if (!overrides) return base;

  const pick = (key: keyof MicrosoftReferenceOverrides, fallback: number | null) =>
    typeof overrides[key] === 'number' ? (overrides[key] as number) : fallback;

  return {
    ...base,
    dailyRecipients: pick('dailyRecipients', base.dailyRecipients),
    recipientsPerMessage: pick('recipientsPerMessage', base.recipientsPerMessage),
    messagesPerMinute: pick('messagesPerMinute', base.messagesPerMinute),
    nonRelationshipDailyRecipients: pick(
      'nonRelationshipDailyRecipients',
      base.nonRelationshipDailyRecipients,
    ),
    notes: [
      ...base.notes,
      ...(overrides.dailyRecipients !== undefined ||
      overrides.recipientsPerMessage !== undefined ||
      overrides.messagesPerMinute !== undefined ||
      overrides.nonRelationshipDailyRecipients !== undefined
        ? ['Reference limits overridden locally for this provider.']
        : []),
    ],
  };
}

/** Consumer domains belong to personal Microsoft accounts. */
export const CONSUMER_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'outlook.com',
  'outlook.co.uk',
  'hotmail.com',
  'live.com',
  'msn.com',
  'passport.com',
]);

/**
 * Classifies an account from the identity Microsoft returns.
 * Used by the pre-activation verification to cross-check the operator's
 * declaration instead of trusting it.
 */
export function classifyAccount(input: {
  userPrincipalName?: string | null;
  assignedLicenseCount?: number | null;
  hasOrganization?: boolean | null;
}): MicrosoftAccountType | null {
  if (input.hasOrganization === true) {
    return 'm365_business';
  }
  if (input.hasOrganization === false) {
    // No tenant: consumer infrastructure. App-only auth never reaches here.
    return input.assignedLicenseCount && input.assignedLicenseCount > 0
      ? 'm365_personal'
      : 'outlook_personal';
  }
  const upn = (input.userPrincipalName ?? '').trim().toLowerCase();
  if (!upn.includes('@')) return null;
  const domain = upn.slice(upn.lastIndexOf('@') + 1);
  if (!CONSUMER_MAIL_DOMAINS.has(domain)) {
    return 'm365_business';
  }
  return input.assignedLicenseCount && input.assignedLicenseCount > 0
    ? 'm365_personal'
    : 'outlook_personal';
}

// ---------------------------------------------------------------------------
// Provider configuration shape (stored as JSON in `providers.config`)
// ---------------------------------------------------------------------------

export type MicrosoftTransport = 'graph' | 'smtp';
export type MicrosoftAuthMode = 'delegated' | 'app';

export interface MicrosoftVerificationSummary {
  passed: boolean;
  verifiedAt: string;
  detectedAccountType: MicrosoftAccountType | null;
  accountHint: string | null;
  checks: MicrosoftVerificationCheck[];
}

export interface MicrosoftVerificationCheck {
  id: string;
  label: string;
  status: 'pass' | 'fail' | 'manual' | 'skipped';
  detail: string;
}

export interface MicrosoftOAuthSummary {
  connectedAt: string;
  account: string | null;
  tid: string | null;
  scopes: string;
}

export interface MicrosoftConfig {
  /** `graph` = Microsoft Graph API (OAuth 2.0), `smtp` = Exchange SMTP AUTH. */
  transport?: MicrosoftTransport;
  /** Graph only. `app` (client credentials) requires a business account. */
  authMode?: MicrosoftAuthMode;
  accountType?: MicrosoftAccountType;
  /** Mailbox UPN / primary address used for Graph sendMail and SMTP AUTH. */
  mailbox?: string;
  /** Entra tenant: GUID, `organizations`, `consumers` or `common`. */
  tenantId?: string;
  /** Expected From address; cross-checked against the mailbox identities. */
  fromAddress?: string;
  /** Operator overrides for the documented reference limits. */
  referenceLimits?: MicrosoftReferenceOverrides;
  /** Result of the last pre-activation verification. */
  microsoftVerification?: MicrosoftVerificationSummary;
  /** Present after a successful delegated OAuth connection. */
  oauth?: MicrosoftOAuthSummary;
}

/** SMTP host derived from the account type (documented endpoints). */
export function smtpHostFor(accountType: MicrosoftAccountType | undefined): string {
  return accountType === 'm365_business' ? 'smtp.office365.com' : 'smtp-mail.outlook.com';
}

/** Default OAuth tenant for an account type (personal accounts need `consumers`). */
export function defaultTenantFor(accountType: MicrosoftAccountType | undefined): string {
  return accountType === 'm365_business' ? 'organizations' : 'consumers';
}
