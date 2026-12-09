import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { badRequest, conflict, notFound, validationFailed } from '../lib/errors';
import { audit } from '../security/audit';
import { getSettings } from '../database/settings';
import { buildCapacityReport } from '../email/capacity';
import { runProviderHealthCheck } from '../email/dispatcher';
import { MICROSOFT_SLUG } from '../email/registry';
import {
  getProviderRow,
  getProviderView,
  listProviders,
  parseConfig,
  updateProvider,
} from '../email/providerRepo';
import { MICROSOFT_ACCOUNT_TYPES, type MicrosoftConfig } from '../microsoft/accountTypes';
import {
  MicrosoftVerifyError,
  isVerificationFresh,
  verifyMicrosoftProvider,
} from '../microsoft/verify';
import {
  DELEGATED_SCOPES,
  MicrosoftAuthError,
  authorizeEndpoint,
  consumeOAuthState,
  createOAuthState,
  decodeJwtHint,
  exchangeAuthorizationCode,
  revokeMicrosoftTokens,
} from '../microsoft/tokens';
import { nowIso } from '../lib/ids';
import { clientIp, getAuth, ok, readJsonBody, requireAuth } from './helpers';

/**
 * Provider configuration (`/api/providers`).
 *
 * Credentials are Worker secrets and never leave the server: responses expose
 * only `secretRef` (the secret's name) and `hasCredential` (present or not).
 *
 * Microsoft 365 is special-cased here because "configured" is not the same as
 * "allowed to send": a Microsoft provider may only be enabled after the
 * pre-activation verification checklist passes, and its OAuth connection is
 * started/finished through dedicated routes.
 */
export const providerRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Microsoft OAuth callback.
//
// Registered BEFORE the session middleware on purpose: Microsoft redirects
// the administrator's browser straight here, and the single-use `state`
// value (bound to the administrator who started the flow, 10-minute TTL,
// consumed exactly once) is the proof — exactly the CSRF protection OAuth
// requires. Everything else in this router still requires a session.
// ---------------------------------------------------------------------------
providerRoutes.get(`/${MICROSOFT_SLUG}/callback`, async (c) => {
  const appUrl = c.env.APP_URL.replace(/\/$/, '');
  // The dashboard is a hash-routed SPA: land on `#/providers` with the result
  // in the query string so the page can report the outcome.
  const redirectTo = (result: string) =>
    c.redirect(`${appUrl}/#/providers?microsoft=${encodeURIComponent(result)}`, 302);

  const oauthError = c.req.query('error');
  const code = c.req.query('code');
  const state = c.req.query('state');

  if (oauthError) {
    return redirectTo(`error:${(c.req.query('error_description') ?? oauthError).slice(0, 80)}`);
  }
  if (!code || !state) {
    return redirectTo('missing_code');
  }

  // Single-use: a replayed or forged state fails here.
  const consumed = await consumeOAuthState(c.env, state);
  if (!consumed) {
    return redirectTo('state_invalid');
  }

  try {
    const row = await getProviderRow(c.env.DB, consumed.providerId);
    if (!row || row.slug !== MICROSOFT_SLUG) {
      return redirectTo('provider_not_found');
    }

    const config = parseConfig(row.config) as MicrosoftConfig;
    const redirectUri = `${appUrl}/api/providers/${MICROSOFT_SLUG}/callback`;
    const result = await exchangeAuthorizationCode(c.env, {
      providerId: row.id,
      code,
      redirectUri,
      config,
    });

    const claims = decodeJwtHint(result.accountHint ?? '');
    const oauth = {
      connectedAt: nowIso(),
      account: result.accountHint ?? claims?.account ?? null,
      tid: claims?.tid ?? null,
      scopes: result.scope,
    };

    // Adopt the connected mailbox when none was configured yet.
    const nextConfig: MicrosoftConfig = {
      ...config,
      oauth,
      ...(config.mailbox ? {} : { mailbox: oauth.account ?? undefined }),
    };

    await c.env.DB.prepare(
      `UPDATE providers SET config = ?, health_status = 'unknown', updated_at = ? WHERE id = ?`,
    )
      .bind(JSON.stringify(nextConfig), nowIso(), row.id)
      .run();

    await audit(c.env.DB, {
      actorUserId: consumed.userId,
      actorType: 'user',
      action: 'provider.microsoft_connected',
      targetType: 'provider',
      targetId: row.id,
      metadata: { account: oauth.account, scopes: oauth.scopes },
      ipAddress: clientIp(c),
    });

    return redirectTo('connected');
  } catch (err) {
    if (err instanceof MicrosoftAuthError) {
      return redirectTo(`auth:${err.kind}`.slice(0, 80));
    }
    return redirectTo('connect_failed');
  }
});

providerRoutes.use('*', requireAuth());

providerRoutes.get('/', async (c) => {
  const providers = await listProviders(c.env.DB, c.env);
  return ok(c, { items: providers });
});

/**
 * Capacity report — reports verified capacity and the shortfall instead of
 * promising the configured target.
 */
providerRoutes.get('/capacity', async (c) => {
  const settings = await getSettings(c.env.DB);
  const report = await buildCapacityReport(c.env, settings);
  return ok(c, report);
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  dailyLimit: z.number().int().min(0).max(1_000_000).nullable().optional(),
  monthlyLimit: z.number().int().min(0).max(100_000_000).nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10_000).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Client-supplied Microsoft configuration.
 *
 * Server-managed fields (`microsoftVerification`, `oauth`) are NOT accepted
 * here: a client must never be able to write its own passing verification.
 */
const microsoftConfigSchema = z.object({
  transport: z.enum(['graph', 'smtp']).default('graph'),
  authMode: z.enum(['delegated', 'app']).default('delegated'),
  accountType: z.enum(['outlook_personal', 'm365_personal', 'm365_business']).optional(),
  mailbox: z.string().trim().max(320).optional(),
  tenantId: z.string().trim().max(200).optional(),
  fromAddress: z.string().trim().max(320).optional(),
  referenceLimits: z
    .object({
      dailyRecipients: z.number().int().min(0).max(1_000_000).optional(),
      recipientsPerMessage: z.number().int().min(1).max(1_000).optional(),
      messagesPerMinute: z.number().int().min(1).max(10_000).optional(),
      nonRelationshipDailyRecipients: z.number().int().min(0).max(1_000_000).optional(),
    })
    .optional(),
});

/** Config keys whose change invalidates a stored verification. */
const VERIFICATION_SENSITIVE_KEYS = [
  'transport',
  'authMode',
  'accountType',
  'mailbox',
  'fromAddress',
] as const;

function validateMicrosoftConfig(input: Record<string, unknown>): MicrosoftConfig {
  const parsed = microsoftConfigSchema.parse(input);

  if (!parsed.accountType) {
    throw validationFailed(
      'Select the Microsoft account type (Outlook.com free, Microsoft 365 Personal, or Microsoft 365 Business / Exchange Online). The three have different limits and are not interchangeable.',
      { field: 'config.accountType' },
    );
  }
  if (!MICROSOFT_ACCOUNT_TYPES.includes(parsed.accountType)) {
    throw validationFailed('Unknown Microsoft account type.', { field: 'config.accountType' });
  }
  if (parsed.transport === 'graph' && !parsed.mailbox) {
    throw validationFailed('The Graph transport needs the mailbox address.', {
      field: 'config.mailbox',
    });
  }
  if (parsed.authMode === 'app' && parsed.accountType !== 'm365_business') {
    throw validationFailed(
      'App-only (client credentials) authentication is only available for work/school Exchange Online tenants. Personal Microsoft accounts must use the delegated "Connect Microsoft account" flow.',
      { field: 'config.authMode' },
    );
  }
  return parsed;
}

providerRoutes.patch('/:id', async (c) => {
  const id = c.req.param('id');
  const body = await readJsonBody(c, patchSchema.parse);

  const existing = await getProviderRow(c.env.DB, id);
  if (!existing) {
    throw notFound('Provider not found.');
  }

  // Lower priority number = preferred. Two enabled providers may not share a
  // priority, otherwise routing order would be ambiguous.
  if (body.priority !== undefined && body.priority !== existing.priority) {
    const clash = await c.env.DB.prepare(`SELECT id FROM providers WHERE priority = ? AND id <> ?`)
      .bind(body.priority, id)
      .first();
    if (clash) {
      throw conflict('Another provider already uses that priority.', { field: 'priority' });
    }
  }

  const isMicrosoft = existing.slug === MICROSOFT_SLUG;
  const existingConfig = parseConfig(existing.config) as MicrosoftConfig;
  let effectiveConfig: Record<string, unknown> | undefined = body.config;
  let identityChanged = false;

  if (isMicrosoft && body.config !== undefined) {
    const microsoftConfig = validateMicrosoftConfig(body.config);

    // Any identity/transport change voids the stored verification: the
    // checklist must be re-run against the new configuration.
    identityChanged = VERIFICATION_SENSITIVE_KEYS.some(
      (key) =>
        JSON.stringify((existingConfig as Record<string, unknown>)[key] ?? null) !==
        JSON.stringify((microsoftConfig as Record<string, unknown>)[key] ?? null),
    );

    effectiveConfig = {
      ...microsoftConfig,
      // Server-managed fields are never taken from the client.
      ...(existingConfig.oauth ? { oauth: existingConfig.oauth } : {}),
      ...(identityChanged || !existingConfig.microsoftVerification
        ? {}
        : { microsoftVerification: existingConfig.microsoftVerification }),
    };
  }

  if (isMicrosoft && body.enabled === true) {
    const candidate = (effectiveConfig ?? existingConfig) as MicrosoftConfig;
    if (!isVerificationFresh(candidate.microsoftVerification)) {
      throw conflict(
        'Run the Microsoft pre-activation verification first: it confirms the account type, authentication, sending permission, sender identity and current restrictions. Enable the provider only after it passes.',
        { code: 'requiresVerification', slug: MICROSOFT_SLUG },
      );
    }
  }

  const row = await updateProvider(c.env.DB, id, {
    ...body,
    ...(effectiveConfig !== undefined ? { config: effectiveConfig } : {}),
  });

  if (isMicrosoft && identityChanged) {
    // The identity changed: the previous pass no longer describes this
    // configuration, so `verified_at` is cleared along with the summary.
    await c.env.DB.prepare(`UPDATE providers SET verified_at = NULL WHERE id = ?`).bind(id).run();
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.updated',
    targetType: 'provider',
    targetId: id,
    metadata: { slug: row.slug, changed: Object.keys(body) },
    ipAddress: clientIp(c),
  });

  const view = await getProviderView(c.env.DB, c.env, id);
  return ok(c, { provider: view });
});

providerRoutes.post('/:id/health', async (c) => {
  const id = c.req.param('id');
  const existing = await getProviderRow(c.env.DB, id);
  if (!existing) {
    throw notFound('Provider not found.');
  }

  const health = await runProviderHealthCheck(c.env, id);
  if (!health) {
    throw notFound('Provider not found.');
  }

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.health_checked',
    targetType: 'provider',
    targetId: id,
    metadata: { slug: existing.slug, status: health.status },
    ipAddress: clientIp(c),
  });

  return ok(c, { healthStatus: health.status, detail: health.detail });
});

providerRoutes.get('/:id', async (c) => {
  const view = await getProviderView(c.env.DB, c.env, c.req.param('id'));
  if (!view) {
    throw notFound('Provider not found.');
  }
  return ok(c, { provider: view });
});

// ---------------------------------------------------------------------------
// Microsoft 365: verification, OAuth connection and disconnection
// ---------------------------------------------------------------------------

/** Loads a provider row or 404s; Microsoft-only routes also check the slug. */
async function requireMicrosoftProvider(c: Context<AppEnv>, id: string) {
  const row = await getProviderRow(c.env.DB, id);
  if (!row) throw notFound('Provider not found.');
  if (row.slug !== MICROSOFT_SLUG) {
    throw badRequest('This action is only available for the Microsoft 365 provider.', {
      slug: row.slug,
    });
  }
  return row;
}

/**
 * Runs the pre-activation checklist. The result is stored on the provider
 * row; a passing verification is required before the provider may be
 * enabled (see PATCH /:id).
 */
providerRoutes.post('/:id/verify', async (c) => {
  const id = c.req.param('id');
  await requireMicrosoftProvider(c, id);

  try {
    const summary = await verifyMicrosoftProvider(c.env, id);

    await audit(c.env.DB, {
      actorUserId: getAuth(c).user.id,
      actorType: 'user',
      action: 'provider.verified',
      targetType: 'provider',
      targetId: id,
      metadata: {
        slug: MICROSOFT_SLUG,
        passed: summary.passed,
        detectedAccountType: summary.detectedAccountType,
        checks: summary.checks.map((check) => `${check.id}:${check.status}`),
      },
      ipAddress: clientIp(c),
    });

    return ok(c, { verification: summary });
  } catch (err) {
    if (err instanceof MicrosoftVerifyError) {
      throw badRequest(err.message);
    }
    throw err;
  }
});

const connectSchema = z.object({
  /** Optional override for the OAuth tenant (defaults per account type). */
  tenantId: z.string().trim().max(200).optional(),
});

/**
 * Starts the delegated OAuth 2.0 authorization-code flow: creates a
 * single-use state bound to this administrator and returns the URL the
 * dashboard must send the browser to.
 */
providerRoutes.post('/:id/microsoft/connect', async (c) => {
  const id = c.req.param('id');
  const row = await requireMicrosoftProvider(c, id);
  const body = await readJsonBody(c, connectSchema.parse, { required: false });

  if (!c.env.MS_CLIENT_ID) {
    throw conflict(
      'MS_CLIENT_ID is not configured. Register an app in Entra ID and set the MS_CLIENT_ID / MS_CLIENT_SECRET Worker secrets first (see docs/MICROSOFT.md).',
      { code: 'microsoft_app_not_configured' },
    );
  }

  const config = parseConfig(row.config) as MicrosoftConfig;
  if (config.transport === 'smtp') {
    throw conflict(
      'This provider uses the SMTP transport. Connect the account through the Graph transport, or configure the SMTP credentials as Worker secrets.',
      { code: 'microsoft_transport_mismatch' },
    );
  }

  const effectiveConfig: MicrosoftConfig = {
    ...config,
    ...(body.tenantId ? { tenantId: body.tenantId } : {}),
  };
  const state = await createOAuthState(c.env, {
    providerId: row.id,
    userId: getAuth(c).user.id,
  });

  const redirectUri = `${c.env.APP_URL.replace(/\/$/, '')}/api/providers/${MICROSOFT_SLUG}/callback`;
  const params = new URLSearchParams({
    client_id: c.env.MS_CLIENT_ID,
    response_type: 'code',
    response_mode: 'query',
    redirect_uri: redirectUri,
    scope: DELEGATED_SCOPES.join(' '),
    state,
    prompt: 'select_account',
  });
  const authorizeUrl = `${authorizeEndpoint(effectiveConfig)}?${params.toString()}`;

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.microsoft_connect_started',
    targetType: 'provider',
    targetId: row.id,
    metadata: { slug: MICROSOFT_SLUG },
    ipAddress: clientIp(c),
  });

  return ok(c, { authorizeUrl, redirectUri, expiresInSeconds: 600 });
});

/** Disconnects the account: tokens are deleted and verification is voided. */
providerRoutes.post('/:id/microsoft/disconnect', async (c) => {
  const id = c.req.param('id');
  const row = await requireMicrosoftProvider(c, id);

  await revokeMicrosoftTokens(c.env, row.id);

  const config = parseConfig(row.config) as MicrosoftConfig;
  const { microsoftVerification: _verification, oauth: _oauth, ...rest } = config;
  await c.env.DB.prepare(
    `UPDATE providers SET config = ?, verified_at = NULL, health_status = 'unknown',
        last_health_detail = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      JSON.stringify(rest),
      'Microsoft account disconnected; reconnect and re-verify before enabling.',
      nowIso(),
      row.id,
    )
    .run();

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'provider.microsoft_disconnected',
    targetType: 'provider',
    targetId: row.id,
    metadata: { slug: MICROSOFT_SLUG },
    ipAddress: clientIp(c),
  });

  return ok(c, { disconnected: true });
});
