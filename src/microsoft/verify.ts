/**
 * Pre-activation verification for the Microsoft 365 provider.
 *
 * Microsoft is the one provider where "configured" is not the same as
 * "allowed to send": the account type, the granted permissions, the sender
 * identity and the account's current restriction state all decide whether a
 * send will be accepted — and published daily limits say nothing about
 * whether bulk sending is permitted at all.
 *
 * The checklist therefore runs before a Microsoft provider may be enabled
 * (`POST /api/providers/:id/verify`), and the result is stored on the
 * provider row (`config.microsoftVerification`, `verified_at`). Enabling
 * without a passing verification younger than {@link VERIFICATION_MAX_AGE_MS}
 * is refused.
 *
 * Checks that cannot be answered programmatically (for example an app-only
 * registration's admin consent, or an account's outbound-spam restriction
 * state in the admin center) are reported as `manual` with instructions —
 * they are never silently treated as a pass.
 */

import type { Env } from '../env';
import { nowIso } from '../lib/ids';
import { first, run } from '../database/db';
import { getProviderRow, parseConfig, resolveCredentials } from '../email/providerRepo';
import { getAdapter } from '../email/registry';
import {
  classifyAccount,
  referenceLimitsFor,
  smtpHostFor,
  type MicrosoftAccountType,
  type MicrosoftConfig,
  type MicrosoftVerificationCheck,
  type MicrosoftVerificationSummary,
} from './accountTypes';
import { getMicrosoftAccessToken, MicrosoftAuthError } from './tokens';
import { runSmtpAuthCheck, type SmtpSession } from './smtp';

/** A verification older than this must be re-run before enabling. */
export const VERIFICATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface VerifyOptions {
  fetchImpl?: typeof fetch;
  /** Test seam for the SMTP AUTH check (avoids opening a real socket). */
  smtpFactory?: () => Promise<SmtpSession>;
}

export class MicrosoftVerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MicrosoftVerifyError';
  }
}

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

/**
 * Runs the checklist and persists the outcome.
 * Throws {@link MicrosoftVerifyError} when the provider is not Microsoft or
 * does not exist; individual check failures are reported inside the summary.
 */
export async function verifyMicrosoftProvider(
  env: Env,
  providerId: string,
  options: VerifyOptions = {},
): Promise<MicrosoftVerificationSummary> {
  const row = await getProviderRow(env.DB, providerId);
  if (!row) throw new MicrosoftVerifyError('Provider not found.');
  if (row.slug !== 'microsoft') {
    throw new MicrosoftVerifyError('Verification is only available for the Microsoft provider.');
  }

  const config = parseConfig(row.config) as MicrosoftConfig;
  const checks: MicrosoftVerificationCheck[] = [];
  const doFetch = options.fetchImpl ?? fetch;

  // --- 1. Configuration ----------------------------------------------------
  const transport = config.transport === 'smtp' ? 'smtp' : 'graph';
  const missing: string[] = [];
  if (!config.accountType) missing.push('accountType');
  if (transport === 'graph' && !config.mailbox?.trim()) missing.push('mailbox');
  if (transport === 'smtp' && !config.fromAddress?.trim()) missing.push('fromAddress');

  if (missing.length > 0) {
    checks.push({
      id: 'configuration',
      label: 'Configuration complete',
      status: 'fail',
      detail: `Missing required Microsoft configuration: ${missing.join(', ')}.`,
    });
  } else {
    checks.push({
      id: 'configuration',
      label: 'Configuration complete',
      status: 'pass',
      detail: `Transport: ${transport}; account type: ${config.accountType}.`,
    });
  }

  const declaredType = config.accountType ?? null;
  let detectedType: MicrosoftAccountType | null = null;
  let tokenScope: string | null = null;

  // --- 2 + 3 + 4. Authentication, account type, sending permission ---------
  if (transport === 'graph') {
    try {
      const token = await getMicrosoftAccessToken(env, providerId, config, options.fetchImpl);
      tokenScope = token.scope;

      checks.push({
        id: 'authentication',
        label: 'Authentication works',
        status: 'pass',
        detail: token.accountHint
          ? `Access token acquired for ${token.accountHint}.`
          : 'Access token acquired.',
      });

      // Account type detection (delegated only: app-only has no /me).
      if (config.authMode === 'app') {
        checks.push({
          id: 'account_type',
          label: 'Account type detected',
          status: 'manual',
          detail:
            'App-only (client credentials) credentials cannot be classified through /me. ' +
            'Confirm in the Microsoft 365 admin center that this is a work/school (Exchange Online) tenant, ' +
            'and set accountType accordingly.',
        });
        checks.push({
          id: 'sending_permission',
          label: 'Sending permission granted',
          status: 'manual',
          detail:
            'Application permission "Mail.Send" requires admin consent, which cannot be confirmed from the token alone. ' +
            'Verify the consent status in Entra ID > App registrations > API permissions.',
        });
      } else {
        const response = await doFetch(
          `${GRAPH_BASE}/me?$select=mail,userPrincipalName,assignedLicenses`,
          { headers: { authorization: `Bearer ${token.token}`, accept: 'application/json' } },
        );
        if (!response.ok) {
          checks.push({
            id: 'account_type',
            label: 'Account type detected',
            status: 'fail',
            detail: `Microsoft Graph /me failed with HTTP ${response.status}; the connection may lack User.Read.`,
          });
        } else {
          const body = (await response.json().catch(() => ({}))) as {
            mail?: string;
            userPrincipalName?: string;
            assignedLicenses?: unknown[];
          };
          const identity = body.mail ?? body.userPrincipalName ?? null;
          detectedType = classifyAccount({
            userPrincipalName: identity,
            assignedLicenseCount: Array.isArray(body.assignedLicenses)
              ? body.assignedLicenses.length
              : 0,
            hasOrganization: true, // /me only exists inside a tenant for work accounts
          });

          // Consumer mailboxes live on outlook.com infrastructure; the /me
          // endpoint is reachable for M365 Personal Outlook.com accounts too,
          // so refine using the address domain.
          if (identity && isConsumerAddress(identity)) {
            detectedType =
              Array.isArray(body.assignedLicenses) && body.assignedLicenses.length > 0
                ? 'm365_personal'
                : 'outlook_personal';
          }

          if (!declaredType) {
            checks.push({
              id: 'account_type',
              label: 'Account type detected',
              status: 'fail',
              detail: `No accountType configured; detected "${detectedType ?? 'unknown'}". Set it before enabling.`,
            });
          } else if (detectedType && detectedType !== declaredType) {
            checks.push({
              id: 'account_type',
              label: 'Account type matches declaration',
              status: 'fail',
              detail:
                `Declared "${declaredType}" but Microsoft reports "${detectedType}". ` +
                'The three account types have different limits — correct the declaration before enabling.',
            });
          } else {
            checks.push({
              id: 'account_type',
              label: 'Account type matches declaration',
              status: 'pass',
              detail: `Detected "${detectedType ?? declaredType}" for ${identity ?? 'the mailbox'}.`,
            });
          }

          const scopeText = (tokenScope ?? '').toLowerCase();
          if (scopeText.includes('mail.send')) {
            checks.push({
              id: 'sending_permission',
              label: 'Sending permission granted',
              status: 'pass',
              detail: 'The delegated token carries the Mail.Send scope.',
            });
          } else {
            checks.push({
              id: 'sending_permission',
              label: 'Sending permission granted',
              status: 'fail',
              detail: `The token scope "${tokenScope ?? 'none'}" does not include Mail.Send. Reconnect the account.`,
            });
          }
        }
      }
    } catch (err) {
      if (err instanceof MicrosoftAuthError) {
        checks.push({
          id: 'authentication',
          label: 'Authentication works',
          status: 'fail',
          detail: err.message,
        });
        checks.push({
          id: 'account_type',
          label: 'Account type detected',
          status: 'skipped',
          detail: 'Authentication failed; account type could not be detected.',
        });
        checks.push({
          id: 'sending_permission',
          label: 'Sending permission granted',
          status: 'skipped',
          detail: 'Authentication failed; permissions could not be checked.',
        });
      } else {
        checks.push({
          id: 'authentication',
          label: 'Authentication works',
          status: 'fail',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } else {
    // --- SMTP transport ----------------------------------------------------
    const credentials = resolveCredentials(
      env,
      'microsoft',
      config as unknown as Record<string, unknown>,
    );
    if (!credentials?.credential2) {
      checks.push({
        id: 'authentication',
        label: 'Authentication works',
        status: 'fail',
        detail:
          'SMTP transport needs the MS_SMTP_USERNAME and MS_SMTP_PASSWORD Worker secrets before verification can run.',
      });
    } else {
      const result = await runSmtpAuthCheck({
        host: smtpHostFor(config.accountType),
        username: credentials.credential,
        password: credentials.credential2,
        ...(options.smtpFactory ? { sessionFactory: options.smtpFactory } : {}),
      });
      checks.push({
        id: 'authentication',
        label: 'Authentication works',
        status: result.ok ? 'pass' : 'fail',
        detail: result.detail,
      });
    }
    checks.push({
      id: 'account_type',
      label: 'Account type matches declaration',
      status: 'manual',
      detail:
        'SMTP AUTH cannot report the account type. Confirm the mailbox is an Exchange Online (work/school) or Outlook.com account and that SMTP AUTH is enabled for it.',
    });
    checks.push({
      id: 'sending_permission',
      label: 'Sending permission granted',
      status: resultStatus(checks, 'authentication'),
      detail:
        'A successful SMTP AUTH means the mailbox may submit mail; Microsoft policy still decides whether a message is accepted.',
    });
  }

  // --- 5. Sender identity ---------------------------------------------------
  const fromAddress = config.fromAddress?.trim().toLowerCase() ?? null;
  const mailbox = config.mailbox?.trim().toLowerCase() ?? null;
  if (!fromAddress) {
    checks.push({
      id: 'sender_identity',
      label: 'Sender identity configured',
      status: transport === 'smtp' ? 'fail' : 'manual',
      detail: 'Set fromAddress to the address the messages must come from.',
    });
  } else if (mailbox && fromAddress !== mailbox && !sameDomain(fromAddress, mailbox)) {
    checks.push({
      id: 'sender_identity',
      label: 'Sender identity matches mailbox',
      status: 'fail',
      detail: `fromAddress ${fromAddress} does not match mailbox ${mailbox}. Microsoft rejects sends from an address the mailbox does not own.`,
    });
  } else {
    checks.push({
      id: 'sender_identity',
      label: 'Sender identity configured',
      status: 'pass',
      detail: `Messages will be sent as ${fromAddress}.`,
    });
  }

  // --- 6. Current restrictions ------------------------------------------------
  const activeHold =
    row.throttle_until &&
    Date.parse(row.throttle_until) > Date.now() &&
    (row.throttle_reason === 'policy_blocked' || row.throttle_reason === 'quota_exceeded');

  if (activeHold) {
    checks.push({
      id: 'restrictions',
      label: 'No active Microsoft restrictions',
      status: 'fail',
      detail:
        `An enforcement hold (${row.throttle_reason}) is active until ${row.throttle_until}. ` +
        'Microsoft stopped this account from sending; do not rotate accounts to work around it — resolve the hold first.',
    });
  } else {
    checks.push({
      id: 'restrictions',
      label: 'No active Microsoft restrictions',
      status: 'manual',
      detail:
        'Confirm in the Microsoft 365 admin center that the mailbox has no outbound spam restriction, ' +
        'that sending is not limited by a transport or anti-spam policy, and that the account complies with ' +
        "Microsoft's acceptable-use policy. Published daily limits do not mean bulk marketing is permitted.",
    });
  }

  const reference = referenceLimitsFor(declaredType, config.referenceLimits);
  if (reference) {
    checks.push({
      id: 'reference_limits',
      label: 'Reference limits loaded',
      status: 'pass',
      detail:
        `${reference.label}: ` +
        (reference.dailyRecipients === null
          ? 'Microsoft publishes no daily figure for this account type.'
          : `${reference.dailyRecipients.toLocaleString()} documented recipients/day (reference only, not capacity).`) +
        ' Set a local daily limit to make this provider count towards capacity.',
    });
  }

  const passed = checks.every((check) => check.status !== 'fail');
  const summary: MicrosoftVerificationSummary = {
    passed,
    verifiedAt: nowIso(),
    detectedAccountType: detectedType,
    accountHint: mailbox ?? fromAddress ?? null,
    checks,
  };

  // Persist: the verification lives in config, and `verified_at` is only set
  // when the checklist passed (the enable gate reads it).
  const nextConfig = { ...config, microsoftVerification: summary };
  await run(
    env.DB,
    `UPDATE providers SET config = ?, verified_at = ?, updated_at = ? WHERE id = ?`,
    [
      JSON.stringify(nextConfig),
      passed ? summary.verifiedAt : row.verified_at,
      nowIso(),
      providerId,
    ],
  );

  return summary;
}

function resultStatus(
  checks: MicrosoftVerificationCheck[],
  id: string,
): MicrosoftVerificationCheck['status'] {
  return checks.find((check) => check.id === id)?.status === 'pass' ? 'pass' : 'fail';
}

function sameDomain(a: string, b: string): boolean {
  return a.slice(a.lastIndexOf('@') + 1) === b.slice(b.lastIndexOf('@') + 1);
}

function isConsumerAddress(address: string): boolean {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return [
    'outlook.com',
    'outlook.co.uk',
    'hotmail.com',
    'live.com',
    'msn.com',
    'passport.com',
  ].includes(domain);
}

/** True when a stored verification is present and fresh enough to enable. */
export function isVerificationFresh(
  summary: MicrosoftVerificationSummary | null | undefined,
  at = Date.now(),
): boolean {
  if (!summary?.passed) return false;
  const parsed = Date.parse(summary.verifiedAt);
  return Number.isFinite(parsed) && at - parsed <= VERIFICATION_MAX_AGE_MS;
}

/** Reads the stored verification summary from a provider config. */
export async function getStoredVerification(
  env: Env,
  providerId: string,
): Promise<MicrosoftVerificationSummary | null> {
  const row = await first<{ config: string }>(env.DB, `SELECT config FROM providers WHERE id = ?`, [
    providerId,
  ]);
  if (!row) return null;
  try {
    const config = JSON.parse(row.config) as MicrosoftConfig;
    return config.microsoftVerification ?? null;
  } catch {
    return null;
  }
}

/** Adapter capability re-check used by the API layer (defensive). */
export function microsoftAdapterRegistered(): boolean {
  return Boolean(getAdapter('microsoft'));
}
