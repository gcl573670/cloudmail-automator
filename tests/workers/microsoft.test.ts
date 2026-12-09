import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dispatchMessage, selectProvider } from '../../src/email/dispatcher';
import { buildCapacityReport } from '../../src/email/capacity';
import { first, run } from '../../src/database/db';
import { decryptSecret, encryptSecret } from '../../src/microsoft/crypto';
import {
  MicrosoftAuthError,
  createOAuthState,
  consumeOAuthState,
  exchangeAuthorizationCode,
  getMicrosoftAccessToken,
  purgeExpiredOAuthStates,
} from '../../src/microsoft/tokens';
import {
  classifySmtpReply,
  dotStuff,
  runSmtpSend,
  type SmtpSendOptions,
  type SmtpSession,
} from '../../src/microsoft/smtp';
import {
  MICROSOFT_REFERENCE_LIMITS,
  classifyAccount,
  referenceLimitsFor,
  type MicrosoftConfig,
} from '../../src/microsoft/accountTypes';
import { isVerificationFresh, verifyMicrosoftProvider } from '../../src/microsoft/verify';
import {
  addToList,
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  env,
  seedContact,
  seedList,
  seedTemplate,
  type AuthSession,
} from './helpers';

const MS_ID = 'provider_microsoft';

const MS_CONFIG: MicrosoftConfig = {
  transport: 'graph',
  authMode: 'delegated',
  accountType: 'm365_business',
  mailbox: 'ops@contoso.onmicrosoft.com',
  fromAddress: 'ops@contoso.onmicrosoft.com',
};

const message = {
  to: 'reader@example.test',
  from: { email: 'ops@contoso.onmicrosoft.com', name: 'Ops' },
  subject: 'Account notification',
  html: '<p>Hello</p>',
  text: 'Hello',
};

let session: AuthSession;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function patchMicrosoft(body: unknown) {
  return authed(session, `/api/providers/${MS_ID}`, { method: 'PATCH', body });
}

/**
 * Enables the Microsoft provider directly in the database.
 *
 * The API-level enable gate (verification required) is tested separately —
 * these tests exercise the *selection*, *capacity* and *routing* rules, so
 * they set up the state the gate would have allowed.
 */
async function enableMicrosoft(dailyLimit: number | null = 100): Promise<void> {
  await run(
    env.DB,
    `UPDATE providers SET enabled = 1, daily_limit = ?, health_status = 'unknown',
        throttle_until = NULL, throttle_reason = NULL, updated_at = ?
      WHERE slug = 'microsoft'`,
    [dailyLimit, new Date().toISOString()],
  );
}

async function setThrottle(untilIso: string | null, reason: string | null): Promise<void> {
  await run(env.DB, `UPDATE providers SET throttle_until = ?, throttle_reason = ? WHERE id = ?`, [
    untilIso,
    reason,
    MS_ID,
  ]);
}

/** Encodes a fake (never-validated) JWT for display-claim tests. */
function fakeJwt(preferredUsername: string, tid = 'tenant-1'): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    preferred_username: preferredUsername,
    tid,
  })}.signature`;
}

function tokenResponse(accessToken: string, refreshToken?: string): Response {
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      refresh_token: refreshToken ?? 'rotated-refresh-token',
      expires_in: 3600,
      scope: 'offline_access Mail.Send User.Read',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Graph `sendMail` mock that answers `202` unless overridden. */
function graphFetch(
  respond: (url: string, init?: RequestInit) => Response | null = () => null,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('login.microsoftonline.com')) {
      return tokenResponse('mock-access-token', 'mock-refresh-token');
    }
    const custom = respond(url, init);
    if (custom) return custom;
    return new Response('{}', {
      status: 202,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

/** A fetch that fails the test if it is ever used. */
const noNetwork = (async () => {
  throw new Error('Unexpected network call in test');
}) as unknown as typeof fetch;

/** Stores a fresh delegated token exactly as the OAuth callback would. */
async function seedFreshToken(
  options: { accessToken?: string; refreshToken?: string } = {},
): Promise<void> {
  await exchangeAuthorizationCode(env, {
    providerId: MS_ID,
    code: 'test-authorization-code',
    redirectUri: 'http://localhost:8787/api/providers/microsoft/callback',
    config: MS_CONFIG,
    fetchImpl: (async () =>
      tokenResponse(
        options.accessToken ?? fakeJwt('ops@contoso.onmicrosoft.com'),
        options.refreshToken ?? 'initial-refresh-token',
      )) as unknown as typeof fetch,
  });
}

async function providerRow() {
  return first<{
    enabled: number;
    config: string;
    daily_limit: number | null;
    health_status: string;
    throttle_until: string | null;
    throttle_reason: string | null;
    verified_at: string | null;
  }>(env.DB, `SELECT * FROM providers WHERE id = ?`, [MS_ID]);
}

/** Scripted SMTP server: answers come from a fixed queue, in order. */
class FakeSmtpSession implements SmtpSession {
  private queue: string[];
  readonly writes: string[] = [];
  tlsStarted = false;
  closed = false;

  constructor(responses: string[]) {
    this.queue = [...responses];
  }

  async readLine(): Promise<string> {
    const line = this.queue.shift();
    if (line === undefined) {
      throw new Error('Fake SMTP server: no scripted response left.');
    }
    return line;
  }

  async write(data: string): Promise<void> {
    this.writes.push(data);
  }

  async startTls(): Promise<void> {
    this.tlsStarted = true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const SMTP_OK_SCRIPT = [
  '220 smtp.office365.com ESMTP Microsoft SMTP Service ready',
  '250-Hello',
  '250 STARTTLS',
  '220 Ready to start TLS',
  '250-Hello',
  '250 AUTH LOGIN PLAIN',
  '334 VXNlcm5hbWU6',
  '334 UGFzc3dvcmQ6',
  '235 2.7.0 Authentication successful',
  '250 2.1.0 Sender OK',
  '250 2.1.5 Recipient OK',
  '354 Start mail input',
  '250 2.0.0 Ok: queued as <ABC123@contoso.onmicrosoft.com>',
  '221 2.0.0 Bye',
];

function smtpOptions(fake: SmtpSession, overrides: Partial<SmtpSendOptions> = {}): SmtpSendOptions {
  return {
    host: 'smtp.office365.com',
    username: 'ops@contoso.onmicrosoft.com',
    password: 'mailbox-password',
    from: 'ops@contoso.onmicrosoft.com',
    to: ['reader@example.test'],
    headers: ['From: Ops <ops@contoso.onmicrosoft.com>', 'Subject: Hi'],
    body: 'line one\r\n.stuffing test',
    session: fake,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------

describe('Microsoft 365 provider', () => {
  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    // Open the sending window around the clock (never time-of-day flaky).
    const { updateSettings } = await import('../../src/database/settings');
    await updateSettings(env.DB, { sendingWindowStart: '00:00', sendingWindowEnd: '00:00' }, null);
  });

  beforeEach(async () => {
    await run(
      env.DB,
      `UPDATE providers SET enabled = 0, config = '{}', daily_limit = NULL,
          health_status = 'unknown', last_health_detail = NULL,
          throttle_until = NULL, throttle_reason = NULL, verified_at = NULL,
          priority = 50, updated_at = ?
        WHERE slug = 'microsoft'`,
      [new Date().toISOString()],
    );
    // Every other provider stays off so Microsoft is the only candidate.
    await run(
      env.DB,
      `UPDATE providers SET enabled = 0, daily_limit = NULL WHERE slug <> 'microsoft'`,
    );
    await run(env.DB, `DELETE FROM provider_oauth_tokens`);
    await run(env.DB, `DELETE FROM oauth_states`);
    await run(env.DB, `DELETE FROM provider_usage`);
    await run(env.DB, `DELETE FROM rate_limits`);
    await run(env.DB, `DELETE FROM delivery_logs`);
  });

  // -------------------------------------------------------------------------
  // Account types: never interchangeable
  // -------------------------------------------------------------------------

  it('keeps the three Microsoft account types and their limits distinct', () => {
    const free = MICROSOFT_REFERENCE_LIMITS.outlook_personal;
    const personal = MICROSOFT_REFERENCE_LIMITS.m365_personal;
    const business = MICROSOFT_REFERENCE_LIMITS.m365_business;

    // Outlook.com free: Microsoft publishes no figure.
    expect(free.dailyRecipients).toBeNull();
    // Microsoft 365 Personal: 5,000/day, 500 per message, 1,000 non-relationship.
    expect(personal.dailyRecipients).toBe(5_000);
    expect(personal.recipientsPerMessage).toBe(500);
    expect(personal.nonRelationshipDailyRecipients).toBe(1_000);
    // Exchange Online: 10,000/day rolling, 30 msgs/min, tenant-wide cap.
    expect(business.dailyRecipients).toBe(10_000);
    expect(business.messagesPerMinute).toBe(30);
    expect(business.tenantWideExternalLimit).toBe(true);

    // The three published figures are not interchangeable.
    const figures = [free.dailyRecipients, personal.dailyRecipients, business.dailyRecipients];
    expect(new Set(figures).size).toBe(3);
  });

  it('classifies accounts and applies local reference-limit overrides', () => {
    expect(
      classifyAccount({
        userPrincipalName: 'someone@outlook.com',
        assignedLicenseCount: 0,
        hasOrganization: false,
      }),
    ).toBe('outlook_personal');
    expect(
      classifyAccount({
        userPrincipalName: 'someone@outlook.com',
        assignedLicenseCount: 1,
        hasOrganization: false,
      }),
    ).toBe('m365_personal');
    expect(
      classifyAccount({ userPrincipalName: 'ops@contoso.onmicrosoft.com', hasOrganization: true }),
    ).toBe('m365_business');

    const overridden = referenceLimitsFor('m365_business', { dailyRecipients: 2_000 });
    expect(overridden?.dailyRecipients).toBe(2_000);
    expect(overridden?.notes.some((note) => note.includes('overridden locally'))).toBe(true);
    expect(referenceLimitsFor(null)).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Reference limits are context, never capacity
  // -------------------------------------------------------------------------

  it('surfaces documented reference limits without counting them as capacity', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(null);

    const before = await buildCapacityReport(env);
    const msBefore = before.providers.find((p) => p.slug === 'microsoft');
    expect(msBefore?.referenceLimits?.dailyRecipients).toBe(10_000);
    expect(msBefore?.availableToday).toBe(0);
    expect(msBefore?.capacitySource).toBe('unknown');
    expect(before.verifiedCapacity).toBe(0);
    expect(before.microsoftAggregate?.configuredCeiling).toBeNull();
    expect(
      before.notes.some((note) => note.includes('reference limit, not available capacity')),
    ).toBe(true);

    // Only a local safety limit turns the provider into counted capacity.
    await patchMicrosoft({ dailyLimit: 100 });
    const after = await buildCapacityReport(env);
    const msAfter = after.providers.find((p) => p.slug === 'microsoft');
    expect(msAfter?.availableToday).toBe(100);
    expect(after.verifiedCapacity).toBe(100);
    expect(msAfter?.referenceLimits?.dailyRecipients).toBe(10_000);
    expect(after.microsoftAggregate?.configuredCeiling).toBe(100);
    expect(after.microsoftAggregate?.providerCount).toBe(1);
    expect(after.microsoftAggregate?.remaining).toBe(100);
  });

  it('reports Microsoft throttling and enforcement holds in the capacity report', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);

    await setThrottle(new Date(Date.now() + 60_000).toISOString(), 'rate_limited');
    const throttled = await buildCapacityReport(env);
    // A rate limit is per-row: it does not open an aggregate enforcement hold.
    expect(throttled.microsoftAggregate?.holdActive).toBe(false);
    expect(throttled.providers.find((p) => p.slug === 'microsoft')?.throttleReason).toBe(
      'rate_limited',
    );
    expect(throttled.notes.some((note) => note.includes('throttled until'))).toBe(true);

    await setThrottle(new Date(Date.now() + 3_600_000).toISOString(), 'policy_blocked');
    const held = await buildCapacityReport(env);
    expect(held.microsoftAggregate?.holdActive).toBe(true);
    expect(held.microsoftAggregate?.holdReason).toBe('policy_blocked');
    expect(held.notes.some((note) => note.includes('enforcement hold active'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Purpose routing: marketing never uses Microsoft 365
  // -------------------------------------------------------------------------

  it('never selects Microsoft 365 for marketing, including by default', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);

    expect(await selectProvider(env, { purpose: 'marketing' })).toBeNull();
    // Conservative default: an unspecified purpose is treated as marketing.
    expect(await selectProvider(env, {})).toBeNull();

    const transactional = await selectProvider(env, { purpose: 'transactional' });
    expect(transactional?.provider.row.slug).toBe('microsoft');
    expect(transactional?.adapter.capabilities.supportsBulkMarketing).toBe(false);
  });

  it('routes transactional sends through Graph and blocks marketing dispatches', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const fetchImpl = graphFetch();

    const marketing = await dispatchMessage(env, message, {
      purpose: 'marketing',
      fetchImpl,
    });
    expect(marketing.ok).toBe(false);
    expect(marketing.error?.code).toBe('no_provider_capacity');

    const transactional = await dispatchMessage(env, message, {
      purpose: 'transactional',
      fetchImpl,
    });
    expect(transactional.ok).toBe(true);
    expect(transactional.providerSlug).toBe('microsoft');
    expect(transactional.providerId).toBe(MS_ID);
  });

  it('keeps a marketing campaign off Microsoft even when it is the only provider', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);

    const templateId = await seedTemplate('microsoft marketing tpl');
    const listId = await seedList('microsoft marketing list');
    const contactId = await seedContact('mkt-reader@example.test');
    await addToList(listId, contactId);

    const created = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'Microsoft marketing campaign',
        subject: 'Newsletter',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'ops@contoso.onmicrosoft.com',
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.campaign.purpose).toBe('marketing');

    const activated = await authed(
      session,
      `/api/campaigns/${created.body.data.campaign.id}/activate`,
      {
        method: 'POST',
      },
    );
    expect(activated.status).toBe(200);

    const { processQueue } = await import('../../src/campaigns/engine');
    const run1 = await processQueue(env, { fetchImpl: graphFetch() });
    expect(run1.sent).toBe(0);

    const recipient = await first<{ status: string; provider_id: string | null }>(
      env.DB,
      `SELECT status, provider_id FROM campaign_recipients WHERE campaign_id = ?`,
      [created.body.data.campaign.id],
    );
    expect(recipient?.status).not.toBe('sent');
    expect(recipient?.provider_id).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Microsoft API error handling (Graph)
  // -------------------------------------------------------------------------

  it('refreshes the access token once when Graph answers 401 and retries', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken({ accessToken: fakeJwt('ops@contoso.onmicrosoft.com') });

    let sendCalls = 0;
    let tokenCalls = 0;
    let seenAuth: string | null = null;

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        tokenCalls += 1;
        return tokenResponse('refreshed-access-token', 'refreshed-refresh-token');
      }
      sendCalls += 1;
      if (sendCalls === 1) {
        return jsonResponse(
          {
            error: {
              code: 'InvalidAuthenticationToken',
              message: 'Access token is expired.',
            },
          },
          401,
        );
      }
      seenAuth = new Headers(init?.headers).get('authorization');
      return new Response('{}', { status: 202, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const result = await dispatchMessage(env, message, { purpose: 'transactional', fetchImpl });
    expect(result.ok).toBe(true);
    expect(sendCalls).toBe(2);
    expect(tokenCalls).toBe(1);
    expect(seenAuth).toBe('Bearer refreshed-access-token');
  });

  it('classifies Graph throttling as rate_limited and opens a throttle window', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const fetchImpl = graphFetch(
      () =>
        new Response(
          JSON.stringify({
            error: { code: 'TooManyRequests', message: 'Application is over its request limit.' },
          }),
          {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '45' },
          },
        ),
    );

    const result = await dispatchMessage(env, message, { purpose: 'transactional', fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('rate_limited');
    expect(result.error?.permanent).toBe(false);
    expect(result.error?.retryAfterMs).toBe(45_000);

    const row = await providerRow();
    expect(row?.throttle_reason).toBe('rate_limited');
    expect(Date.parse(row!.throttle_until!)).toBeGreaterThan(Date.now());

    // The row-level throttle stops further Microsoft sends for the window.
    expect(await selectProvider(env, { purpose: 'transactional' })).toBeNull();
  });

  it('treats a Graph 403 as a permanent permission failure', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const fetchImpl = graphFetch(() =>
      jsonResponse(
        {
          error: {
            code: 'ErrorAccessDenied',
            message: 'Access is denied. Check credentials and permission.',
          },
        },
        403,
      ),
    );

    const result = await dispatchMessage(env, message, { purpose: 'transactional', fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('auth_failed');
    expect(result.error?.permanent).toBe(true);

    const row = await providerRow();
    expect(row?.health_status).toBe('unhealthy');
  });

  it('classifies invalid recipients as permanent', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const fetchImpl = graphFetch(() =>
      jsonResponse(
        { error: { code: 'InvalidRecipient', message: 'Recipient address is invalid.' } },
        400,
      ),
    );

    const result = await dispatchMessage(env, message, { purpose: 'transactional', fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('invalid_recipients');
    expect(result.error?.permanent).toBe(true);
  });

  // -------------------------------------------------------------------------
  // No account rotation on enforcement
  // -------------------------------------------------------------------------

  it('holds every Microsoft send while an enforcement hold is active', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    // Microsoft stopped this account: policy enforcement, not rate limiting.
    await setThrottle(new Date(Date.now() + 3_600_000).toISOString(), 'policy_blocked');

    const blocked = await dispatchMessage(env, message, {
      purpose: 'transactional',
      fetchImpl: graphFetch(),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe('no_provider_capacity');

    // Expiry of the hold restores sending (no new account is involved).
    await setThrottle(new Date(Date.now() - 1_000).toISOString(), 'policy_blocked');
    const allowed = await selectProvider(env, { purpose: 'transactional' });
    expect(allowed?.provider.row.slug).toBe('microsoft');
  });

  it('records a quota hold when the mailbox reports a quota problem', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const fetchImpl = graphFetch(() =>
      jsonResponse(
        { error: { code: 'QuotaExceeded', message: 'Sending quota has been exceeded.' } },
        403,
      ),
    );

    const result = await dispatchMessage(env, message, { purpose: 'transactional', fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('quota_exceeded');

    const row = await providerRow();
    expect(row?.throttle_reason).toBe('quota_exceeded');

    const report = await buildCapacityReport(env);
    expect(report.microsoftAggregate?.holdActive).toBe(true);
    expect(report.microsoftAggregate?.holdReason).toBe('quota_exceeded');
  });

  // -------------------------------------------------------------------------
  // OAuth 2.0 connection, tokens and state
  // -------------------------------------------------------------------------

  it('starts the OAuth flow with the expected Microsoft parameters', async () => {
    const connect = await authed(session, `/api/providers/${MS_ID}/microsoft/connect`, {
      method: 'POST',
      body: {},
    });
    expect(connect.status).toBe(200);

    const url = new URL(connect.body.data.authorizeUrl);
    expect(url.hostname).toBe('login.microsoftonline.com');
    expect(url.searchParams.get('client_id')).toBe('test-ms-client-id');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://localhost:8787/api/providers/microsoft/callback',
    );
    expect(url.searchParams.get('scope')).toContain('Mail.Send');
    expect(url.searchParams.get('scope')).toContain('offline_access');
    expect(url.searchParams.get('state')).toMatch(/^[0-9a-f]{64}$/);
    expect(connect.body.data.expiresInSeconds).toBe(600);
  });

  it('validates the OAuth callback state before exchanging the code', async () => {
    // No session: the callback is a top-level redirect from Microsoft, so it
    // must not be blocked by the session middleware (state is the proof).
    // `redirect: 'manual'` keeps the 302 instead of following it to the SPA.
    const missing = await call('/api/providers/microsoft/callback', { redirect: 'manual' });
    expect(missing.status).toBe(302);
    expect(missing.headers.get('location')).toContain('microsoft=missing_code');

    const forged = await call('/api/providers/microsoft/callback?code=abc&state=forged', {
      redirect: 'manual',
    });
    expect(forged.status).toBe(302);
    expect(forged.headers.get('location')).toContain('microsoft=state_invalid');
  });

  it('consumes OAuth state exactly once', async () => {
    const state = await createOAuthState(env, { providerId: MS_ID, userId: 'user-1' });
    expect(await consumeOAuthState(env, state)).toEqual({
      providerId: MS_ID,
      userId: 'user-1',
    });
    // Single use: a replayed callback fails even before the TTL expires.
    expect(await consumeOAuthState(env, state)).toBeNull();

    const expired = await createOAuthState(env, { providerId: MS_ID, userId: 'user-1' });
    await run(env.DB, `UPDATE oauth_states SET expires_at = ? WHERE state = ?`, [
      new Date(Date.now() - 1_000).toISOString(),
      expired,
    ]);
    expect(await consumeOAuthState(env, expired)).toBeNull();

    // An expired state that was never presented is swept by the cleanup cron.
    const stale = await createOAuthState(env, { providerId: MS_ID, userId: 'user-1' });
    await run(env.DB, `UPDATE oauth_states SET expires_at = ? WHERE state = ?`, [
      new Date(Date.now() - 1_000).toISOString(),
      stale,
    ]);
    const purged = await purgeExpiredOAuthStates(env);
    expect(purged).toBeGreaterThanOrEqual(1);
  });

  it('stores tokens encrypted at rest and refreshes them before expiry', async () => {
    const initialAccess = fakeJwt('ops@contoso.onmicrosoft.com');
    const stored = await exchangeAuthorizationCode(env, {
      providerId: MS_ID,
      code: 'auth-code',
      redirectUri: 'http://localhost:8787/api/providers/microsoft/callback',
      config: MS_CONFIG,
      fetchImpl: (async () =>
        tokenResponse(initialAccess, 'initial-refresh-token')) as unknown as typeof fetch,
    });
    expect(stored.accountHint).toBe('ops@contoso.onmicrosoft.com');

    // Encrypted at rest: neither token appears in the database in plaintext.
    const raw = await first<{ access_token_enc: string; refresh_token_enc: string | null }>(
      env.DB,
      `SELECT access_token_enc, refresh_token_enc FROM provider_oauth_tokens WHERE provider_id = ?`,
      [MS_ID],
    );
    expect(raw?.access_token_enc.startsWith('v1.')).toBe(true);
    expect(raw?.access_token_enc).not.toBe(initialAccess);
    expect(raw?.refresh_token_enc).not.toContain('initial-refresh-token');
    expect(await decryptSecret(env, raw!.access_token_enc)).toBe(initialAccess);
    expect(await decryptSecret(env, raw!.refresh_token_enc!)).toBe('initial-refresh-token');

    // A still-valid token is used without any network call.
    const fresh = await getMicrosoftAccessToken(env, MS_ID, MS_CONFIG, noNetwork);
    expect(fresh.token).toBe(initialAccess);

    // An expired token is refreshed; Microsoft's rotated refresh token wins.
    await run(env.DB, `UPDATE provider_oauth_tokens SET expires_at = ? WHERE provider_id = ?`, [
      new Date(Date.now() - 1_000).toISOString(),
      MS_ID,
    ]);
    let tokenCalls = 0;
    const refreshed = await getMicrosoftAccessToken(env, MS_ID, MS_CONFIG, (async () => {
      tokenCalls += 1;
      return tokenResponse('new-access-token', 'new-refresh-token');
    }) as unknown as typeof fetch);
    expect(refreshed.token).toBe('new-access-token');
    expect(tokenCalls).toBe(1);

    const after = await first<{
      access_token_enc: string;
      refresh_token_enc: string | null;
      expires_at: string;
    }>(
      env.DB,
      `SELECT access_token_enc, refresh_token_enc, expires_at FROM provider_oauth_tokens WHERE provider_id = ?`,
      [MS_ID],
    );
    expect(await decryptSecret(env, after!.access_token_enc)).toBe('new-access-token');
    expect(await decryptSecret(env, after!.refresh_token_enc!)).toBe('new-refresh-token');
    expect(Date.parse(after!.expires_at)).toBeGreaterThan(Date.now());
  });

  it('asks for a reconnect when Microsoft rejects the refresh token', async () => {
    await seedFreshToken();
    await run(env.DB, `UPDATE provider_oauth_tokens SET expires_at = ? WHERE provider_id = ?`, [
      new Date(Date.now() - 1_000).toISOString(),
      MS_ID,
    ]);

    const revoked = (async () =>
      jsonResponse(
        {
          error: 'invalid_grant',
          error_description: 'AADSTS70000: Refresh token is revoked by the user.',
        },
        400,
      )) as unknown as typeof fetch;

    await expect(getMicrosoftAccessToken(env, MS_ID, MS_CONFIG, revoked)).rejects.toMatchObject({
      kind: 'reconnect_required',
    });

    // A revoked connection refuses immediately, without touching the network.
    await run(env.DB, `UPDATE provider_oauth_tokens SET revoked_at = ? WHERE provider_id = ?`, [
      new Date().toISOString(),
      MS_ID,
    ]);
    await expect(getMicrosoftAccessToken(env, MS_ID, MS_CONFIG, noNetwork)).rejects.toBeInstanceOf(
      MicrosoftAuthError,
    );
  });

  it('disconnects the account, deleting tokens and voiding verification', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await seedFreshToken();

    const disconnect = await authed(session, `/api/providers/${MS_ID}/microsoft/disconnect`, {
      method: 'POST',
    });
    expect(disconnect.status).toBe(200);

    const row = await providerRow();
    const config = JSON.parse(row!.config) as Record<string, unknown>;
    expect(config.oauth).toBeUndefined();
    expect(row?.verified_at).toBeNull();

    const tokens = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM provider_oauth_tokens WHERE provider_id = ?`,
      [MS_ID],
    );
    expect(tokens?.n).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Pre-activation verification and the enable gate
  // -------------------------------------------------------------------------

  it('refuses to enable Microsoft 365 without a passing verification', async () => {
    await patchMicrosoft({ config: MS_CONFIG });

    const denied = await patchMicrosoft({ enabled: true });
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe('conflict');
    expect(denied.body.error.details.code).toBe('requiresVerification');

    // The checklist runs and fails honestly when no account is connected.
    const verified = await authed(session, `/api/providers/${MS_ID}/verify`, { method: 'POST' });
    expect(verified.status).toBe(200);
    expect(verified.body.data.verification.passed).toBe(false);
    const authCheck = verified.body.data.verification.checks.find(
      (check: { id: string }) => check.id === 'authentication',
    );
    expect(authCheck.status).toBe('fail');
    expect(
      verified.body.data.verification.checks.some(
        (check: { status: string }) => check.status === 'manual',
      ),
    ).toBe(true);

    const stillDenied = await patchMicrosoft({ enabled: true });
    expect(stillDenied.status).toBe(409);
  });

  it('verifies account type, permissions, identity and restrictions before enabling', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await seedFreshToken();

    // Unit-level run with a mocked Graph (the API route would use real fetch).
    const summary = await verifyMicrosoftProvider(env, MS_ID, {
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return tokenResponse(fakeJwt('ops@contoso.onmicrosoft.com'));
        }
        if (url.includes('/me')) {
          return jsonResponse({
            mail: 'ops@contoso.onmicrosoft.com',
            userPrincipalName: 'ops@contoso.onmicrosoft.com',
            assignedLicenses: [],
          });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch,
    });

    expect(summary.passed).toBe(true);
    expect(summary.detectedAccountType).toBe('m365_business');
    const byId = Object.fromEntries(summary.checks.map((check) => [check.id, check]));
    expect(byId.configuration?.status).toBe('pass');
    expect(byId.authentication?.status).toBe('pass');
    expect(byId.account_type?.status).toBe('pass');
    expect(byId.sending_permission?.status).toBe('pass');
    expect(byId.sender_identity?.status).toBe('pass');
    // Restrictions need a human decision in the admin center — never a silent pass.
    expect(byId.restrictions?.status).toBe('manual');
    expect(byId.reference_limits?.detail).toContain('reference');

    const row = await providerRow();
    expect(row?.verified_at).toBe(summary.verifiedAt);
    expect(isVerificationFresh(JSON.parse(row!.config).microsoftVerification)).toBe(true);

    // With a fresh pass, enabling succeeds.
    const enabled = await patchMicrosoft({ enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data.provider.enabled).toBe(true);
  });

  it('rejects invalid Microsoft configuration', async () => {
    const noAccountType = await patchMicrosoft({ config: { transport: 'graph' } });
    expect(noAccountType.status).toBe(422);

    const appOnlyPersonal = await patchMicrosoft({
      config: { ...MS_CONFIG, authMode: 'app', accountType: 'outlook_personal' },
    });
    expect(appOnlyPersonal.status).toBe(422);
    expect(appOnlyPersonal.body.error.message).toContain('work/school');

    const noMailbox = await patchMicrosoft({
      config: { transport: 'graph', accountType: 'm365_business' },
    });
    expect(noMailbox.status).toBe(422);
  });

  it('voids verification when the identity changes', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await seedFreshToken();
    const summary = await verifyMicrosoftProvider(env, MS_ID, {
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return tokenResponse(fakeJwt('ops@contoso.onmicrosoft.com'));
        }
        if (url.includes('/me')) {
          return jsonResponse({
            mail: 'ops@contoso.onmicrosoft.com',
            userPrincipalName: 'ops@contoso.onmicrosoft.com',
            assignedLicenses: [],
          });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch,
    });
    expect(summary.passed).toBe(true);

    // Changing the mailbox must invalidate the previous pass.
    const changed = await patchMicrosoft({
      config: { ...MS_CONFIG, mailbox: 'other@contoso.onmicrosoft.com' },
    });
    expect(changed.status).toBe(200);

    const row = await providerRow();
    expect(row?.verified_at).toBeNull();
    expect(
      isVerificationFresh((JSON.parse(row!.config) as MicrosoftConfig).microsoftVerification),
    ).toBe(false);

    const denied = await patchMicrosoft({ enabled: true });
    expect(denied.status).toBe(409);
  });

  // -------------------------------------------------------------------------
  // SMTP AUTH transport
  // -------------------------------------------------------------------------

  it('completes a full SMTP submission over STARTTLS with dot-stuffing', async () => {
    const fake = new FakeSmtpSession(SMTP_OK_SCRIPT);
    const outcome = await runSmtpSend(smtpOptions(fake));

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.messageId).toBe('ABC123@contoso.onmicrosoft.com');
    }
    expect(fake.tlsStarted).toBe(true);
    expect(fake.closed).toBe(true);

    const transcript = fake.writes.join('');
    expect(transcript).toContain('EHLO cloudmail-automator');
    expect(transcript).toContain('STARTTLS');
    expect(transcript).toContain('AUTH LOGIN');
    expect(transcript).toContain('MAIL FROM:<ops@contoso.onmicrosoft.com>');
    expect(transcript).toContain('RCPT TO:<reader@example.test>');
    expect(transcript).toContain('DATA');
    // RFC 5321 dot-stuffing plus the end-of-data marker.
    expect(transcript).toContain('\r\n..stuffing test\r\n.\r\n');
    expect(transcript).toContain('QUIT');
    expect(dotStuff('.line')).toBe('..line');
  });

  it('classifies Microsoft SMTP replies correctly', () => {
    const quota = classifySmtpReply(
      {
        code: 554,
        lines: ['554 5.2.0 SubmissionQuotaExceeded'],
        text: '554 5.2.0 SubmissionQuotaExceeded',
      },
      'data',
    );
    expect(quota.code).toBe('quota_exceeded');
    expect(quota.permanent).toBe(false);

    const policy = classifySmtpReply(
      {
        code: 550,
        lines: ['550 5.7.1 Message rejected due to policy restrictions'],
        text: '550 5.7.1 Message rejected due to policy restrictions',
      },
      'rcpt',
    );
    expect(policy.code).toBe('policy_blocked');
    expect(policy.permanent).toBe(false);

    const auth = classifySmtpReply(
      {
        code: 535,
        lines: ['535 5.7.3 Authentication unsuccessful'],
        text: '535 5.7.3 Authentication unsuccessful',
      },
      'auth',
    );
    expect(auth.code).toBe('auth_failed');
    expect(auth.permanent).toBe(true);

    const throttled = classifySmtpReply(
      {
        code: 432,
        lines: ['432 4.3.2 Concurrent connections limit'],
        text: '432 4.3.2 Concurrent connections limit',
      },
      'mailfrom',
    );
    expect(throttled.code).toBe('rate_limited');
    expect(throttled.permanent).toBe(false);
  });

  it('defers a SMTP submission when the mailbox hits its quota', async () => {
    const fake = new FakeSmtpSession([
      ...SMTP_OK_SCRIPT.slice(0, 12),
      '554 5.2.0 SubmissionQuotaExceeded: exceeding the recipient rate limit',
    ]);
    const outcome = await runSmtpSend(smtpOptions(fake));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('quota_exceeded');
      expect(outcome.error.permanent).toBe(false);
    }
    expect(fake.closed).toBe(true);
  });

  it('sends through the SMTP transport and records an enforcement hold on quota', async () => {
    await patchMicrosoft({
      config: { ...MS_CONFIG, transport: 'smtp', mailbox: undefined },
    });
    // validateMicrosoftConfig requires a mailbox only for Graph; SMTP needs
    // fromAddress, which MS_CONFIG provides.
    await enableMicrosoft(100);

    const goodSession = () => new FakeSmtpSession(SMTP_OK_SCRIPT);
    const sent = await dispatchMessage(env, message, {
      purpose: 'transactional',
      smtpFactory: async () => goodSession(),
    });
    expect(sent.ok).toBe(true);
    expect(sent.providerSlug).toBe('microsoft');

    const quotaSession = () =>
      new FakeSmtpSession([
        ...SMTP_OK_SCRIPT.slice(0, 12),
        '554 5.2.0 SubmissionQuotaExceeded: mailbox quota reached',
      ]);
    const quota = await dispatchMessage(env, message, {
      purpose: 'transactional',
      smtpFactory: async () => quotaSession(),
    });
    expect(quota.ok).toBe(false);
    expect(quota.error?.code).toBe('quota_exceeded');

    const row = await providerRow();
    expect(row?.throttle_reason).toBe('quota_exceeded');
  });

  // -------------------------------------------------------------------------
  // Campaign purpose
  // -------------------------------------------------------------------------

  it('stores the campaign purpose and defaults to the conservative value', async () => {
    const templateId = await seedTemplate('purpose tpl');
    const listId = await seedList('purpose list');

    const base = {
      subject: 'Hello',
      templateId,
      listIds: [listId],
      senderName: 'Acme',
      senderEmail: 'ops@contoso.onmicrosoft.com',
    };

    const created = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: { name: 'Default purpose campaign', ...base },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.campaign.purpose).toBe('marketing');

    const transactional = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: { name: 'Transactional campaign', ...base, purpose: 'transactional' },
    });
    expect(transactional.body.data.campaign.purpose).toBe('transactional');

    const patched = await authed(session, `/api/campaigns/${transactional.body.data.campaign.id}`, {
      method: 'PATCH',
      body: { purpose: 'marketing' },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.data.campaign.purpose).toBe('marketing');

    const invalid = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: { name: 'Bad purpose campaign', ...base, purpose: 'bulk' },
    });
    expect(invalid.status).toBe(422);
  });

  it('sends a transactional campaign through Microsoft in the queue', async () => {
    await patchMicrosoft({ config: MS_CONFIG });
    await enableMicrosoft(100);
    await seedFreshToken();

    const templateId = await seedTemplate('microsoft tx tpl');
    const listId = await seedList('microsoft tx list');
    const contactId = await seedContact('tx-reader@example.test');
    await addToList(listId, contactId);

    const created = await authed(session, '/api/campaigns', {
      method: 'POST',
      body: {
        name: 'Microsoft transactional campaign',
        subject: 'Receipt',
        templateId,
        listIds: [listId],
        senderName: 'Acme',
        senderEmail: 'ops@contoso.onmicrosoft.com',
        purpose: 'transactional',
      },
    });
    expect(created.status).toBe(201);

    const activated = await authed(
      session,
      `/api/campaigns/${created.body.data.campaign.id}/activate`,
      {
        method: 'POST',
      },
    );
    expect(activated.status).toBe(200);

    const { processQueue } = await import('../../src/campaigns/engine');
    const result = await processQueue(env, { fetchImpl: graphFetch() });
    expect(result.sent).toBe(1);

    const recipient = await first<{ status: string; provider_id: string | null }>(
      env.DB,
      `SELECT status, provider_id FROM campaign_recipients WHERE campaign_id = ?`,
      [created.body.data.campaign.id],
    );
    expect(recipient?.status).toBe('sent');
    expect(recipient?.provider_id).toBe(MS_ID);

    // Sending history: usage + delivery log are recorded against Microsoft.
    const usage = await first<{ sent_count: number }>(
      env.DB,
      `SELECT sent_count FROM provider_usage WHERE provider_id = ?`,
      [MS_ID],
    );
    expect(usage?.sent_count).toBe(1);

    const log = await first<{ n: number }>(
      env.DB,
      `SELECT count(*) AS n FROM delivery_logs WHERE campaign_id = ? AND event = 'accepted'`,
      [created.body.data.campaign.id],
    );
    expect(log?.n).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Encryption helper
  // -------------------------------------------------------------------------

  it('encrypts and decrypts with a versioned payload', async () => {
    const ciphertext = await encryptSecret(env, 'super-secret-value');
    expect(ciphertext.startsWith('v1.')).toBe(true);
    expect(ciphertext).not.toContain('super-secret-value');
    expect(await decryptSecret(env, ciphertext)).toBe('super-secret-value');

    await expect(decryptSecret(env, 'v2.broken.payload')).rejects.toThrow(
      /Unsupported Microsoft token payload/,
    );
    await expect(decryptSecret(env, 'not-a-token')).rejects.toThrow();
  });
});
