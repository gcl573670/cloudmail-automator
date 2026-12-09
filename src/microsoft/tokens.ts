/**
 * Microsoft identity platform (OAuth 2.0) integration.
 *
 * Two grant types are supported, matching how the two transports authenticate:
 *
 *   * `delegated` — an administrator connects their Microsoft account through
 *     the authorization-code flow. We receive an access token plus a rotating
 *     refresh token; both are stored encrypted (src/microsoft/crypto.ts) and
 *     the access token is refreshed automatically shortly before expiry.
 *   * `app` — client-credentials (daemon) using `Mail.Send` *application*
 *     permission. Only possible on a work/school (Exchange Online) tenant;
 *     consumer Microsoft accounts have no organization endpoint.
 *
 * Expiration handling: tokens are considered expired `TOKEN_SKEW_MS` before
 * their real expiry so a request never starts with a token that dies
 * mid-flight. A rejected refresh (`invalid_grant`) marks the connection
 * revoked and raises `MicrosoftAuthError` with `kind: 'reconnect_required'`,
 * which the adapter surfaces as a permanent auth failure — the platform then
 * asks a human to reconnect rather than silently retrying forever.
 */

import type { Env } from '../env';
import { decryptSecret, encryptSecret } from './crypto';
import { defaultTenantFor, type MicrosoftConfig } from './accountTypes';

/** Refresh this long before the token actually expires. */
export const TOKEN_SKEW_MS = 120_000;

/** Delegated scopes requested at connection time. */
export const DELEGATED_SCOPES = ['offline_access', 'Mail.Send', 'User.Read'];

export type MicrosoftAuthErrorKind =
  'credentials_missing' | 'not_connected' | 'reconnect_required' | 'token_request_failed';

export class MicrosoftAuthError extends Error {
  readonly kind: MicrosoftAuthErrorKind;

  constructor(kind: MicrosoftAuthErrorKind, message: string) {
    super(message);
    this.name = 'MicrosoftAuthError';
    this.kind = kind;
  }
}

export interface TokenRow {
  provider_id: string;
  mode: 'delegated' | 'app';
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at: string;
  scope: string | null;
  account_hint: string | null;
  revoked_at: string | null;
}

export interface AccessToken {
  token: string;
  scope: string | null;
  accountHint: string | null;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
}

function tenantOf(config: MicrosoftConfig | undefined): string {
  const tenant = config?.tenantId?.trim();
  if (tenant) return tenant;
  return defaultTenantFor(config?.accountType);
}

export function tokenEndpoint(config: MicrosoftConfig | undefined): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantOf(config))}/oauth2/v2.0/token`;
}

export function authorizeEndpoint(config: MicrosoftConfig | undefined): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantOf(config))}/oauth2/v2.0/authorize`;
}

function requireClientCredentials(env: Env): { clientId: string; clientSecret: string } {
  const clientId = env.MS_CLIENT_ID;
  const clientSecret = env.MS_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new MicrosoftAuthError(
      'credentials_missing',
      'Microsoft Graph credentials are not configured. Set the MS_CLIENT_ID and ' +
        'MS_CLIENT_SECRET Worker secrets (Entra app registration) first.',
    );
  }
  return { clientId, clientSecret };
}

async function postToken(
  env: Env,
  config: MicrosoftConfig | undefined,
  params: Record<string, string>,
  fetchImpl?: typeof fetch,
): Promise<TokenResponse> {
  const { clientId, clientSecret } = requireClientCredentials(env);
  const body = new URLSearchParams({
    ...params,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const doFetch = fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(tokenEndpoint(config), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
    });
  } catch (err) {
    throw new MicrosoftAuthError(
      'token_request_failed',
      `Could not reach the Microsoft identity platform: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const payload = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || payload.error) {
    const description = payload.error_description ?? payload.error ?? `HTTP ${response.status}`;
    if (payload.error === 'invalid_grant' || payload.error === 'invalid_client') {
      throw new MicrosoftAuthError(
        'reconnect_required',
        `Microsoft rejected the stored credentials (${description}). ` +
          'Reconnect the Microsoft account.',
      );
    }
    throw new MicrosoftAuthError(
      'token_request_failed',
      `Microsoft token request failed: ${description}`.slice(0, 500),
    );
  }
  if (!payload.access_token) {
    throw new MicrosoftAuthError('token_request_failed', 'Microsoft returned no access token.');
  }
  return payload;
}

async function readTokenRow(env: Env, providerId: string): Promise<TokenRow | null> {
  return env.DB.prepare(`SELECT * FROM provider_oauth_tokens WHERE provider_id = ?`)
    .bind(providerId)
    .first<TokenRow>();
}

async function upsertTokenRow(
  env: Env,
  providerId: string,
  input: {
    mode: 'delegated' | 'app';
    accessToken: string;
    refreshToken?: string | null;
    expiresIn: number;
    scope?: string | null;
    accountHint?: string | null;
    revoked?: boolean;
  },
): Promise<void> {
  const now = Date.now();
  const expiresAt = new Date(now + Math.max(60, input.expiresIn) * 1000).toISOString();
  const accessEnc = await encryptSecret(env, input.accessToken);
  const refreshEnc = input.refreshToken ? await encryptSecret(env, input.refreshToken) : null;

  await env.DB.prepare(
    `INSERT INTO provider_oauth_tokens
       (provider_id, mode, access_token_enc, refresh_token_enc, expires_at, scope,
        account_hint, revoked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (provider_id) DO UPDATE SET
       mode = excluded.mode,
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(excluded.refresh_token_enc, provider_oauth_tokens.refresh_token_enc),
       expires_at = excluded.expires_at,
       scope = COALESCE(excluded.scope, provider_oauth_tokens.scope),
       account_hint = COALESCE(excluded.account_hint, provider_oauth_tokens.account_hint),
       revoked_at = excluded.revoked_at,
       updated_at = excluded.updated_at`,
  )
    .bind(
      providerId,
      input.mode,
      accessEnc,
      refreshEnc,
      expiresAt,
      input.scope ?? null,
      input.accountHint ?? null,
      input.revoked ? new Date(now).toISOString() : null,
      new Date(now).toISOString(),
      new Date(now).toISOString(),
    )
    .run();
}

function expiresInOf(payload: TokenResponse): number {
  const raw =
    typeof payload.expires_in === 'string' ? Number(payload.expires_in) : payload.expires_in;
  return Number.isFinite(raw) && raw ? raw : 3600;
}

/**
 * Returns a valid access token for the provider, acquiring or refreshing it
 * as needed. Never logs or returns the refresh token.
 *
 * `force: true` skips the freshness check and refreshes immediately — used
 * when Microsoft answers a send with 401 (token expired mid-flight or was
 * revoked server-side).
 */
export async function getMicrosoftAccessToken(
  env: Env,
  providerId: string,
  config: MicrosoftConfig | undefined,
  fetchImpl?: typeof fetch,
  options: { force?: boolean } = {},
): Promise<AccessToken> {
  const row = await readTokenRow(env, providerId);

  if (row?.revoked_at) {
    throw new MicrosoftAuthError(
      'reconnect_required',
      'The Microsoft connection was revoked. Reconnect the account from the Providers page.',
    );
  }

  const mode: 'delegated' | 'app' = config?.authMode === 'app' ? 'app' : 'delegated';

  if (row && !row.revoked_at && !options.force) {
    const expiresAt = Date.parse(row.expires_at);
    if (Number.isFinite(expiresAt) && expiresAt - TOKEN_SKEW_MS > Date.now()) {
      const token = await decryptSecret(env, row.access_token_enc);
      return { token, scope: row.scope, accountHint: row.account_hint };
    }
  }

  if (mode === 'app') {
    const payload = await postToken(
      env,
      config,
      { grant_type: 'client_credentials', scope: 'https://graph.microsoft.com/.default' },
      fetchImpl,
    );
    await upsertTokenRow(env, providerId, {
      mode: 'app',
      accessToken: payload.access_token!,
      refreshToken: null,
      expiresIn: expiresInOf(payload),
      scope: payload.scope ?? null,
      accountHint: config?.mailbox ?? null,
    });
    return {
      token: payload.access_token!,
      scope: payload.scope ?? null,
      accountHint: config?.mailbox ?? null,
    };
  }

  // --- delegated -----------------------------------------------------------
  if (!row?.refresh_token_enc) {
    throw new MicrosoftAuthError(
      'not_connected',
      'No Microsoft account is connected for this provider. Use "Connect Microsoft account" first.',
    );
  }

  const refreshToken = await decryptSecret(env, row.refresh_token_enc);
  const payload = await postToken(
    env,
    config,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    fetchImpl,
  );

  await upsertTokenRow(env, providerId, {
    mode: 'delegated',
    accessToken: payload.access_token!,
    // Microsoft rotates refresh tokens; keep the old one when none is returned.
    refreshToken: payload.refresh_token ?? refreshToken,
    expiresIn: expiresInOf(payload),
    scope: payload.scope ?? row.scope,
    accountHint: row.account_hint,
  });

  return {
    token: payload.access_token!,
    scope: payload.scope ?? row.scope,
    accountHint: row.account_hint,
  };
}

/**
 * Exchanges the authorization-code callback for tokens and persists them.
 * Called once per connection; subsequent sends only refresh.
 */
export async function exchangeAuthorizationCode(
  env: Env,
  options: {
    providerId: string;
    code: string;
    redirectUri: string;
    config?: MicrosoftConfig;
    fetchImpl?: typeof fetch;
  },
): Promise<{ accountHint: string | null; scope: string }> {
  const payload = await postToken(
    env,
    options.config,
    {
      grant_type: 'authorization_code',
      code: options.code,
      redirect_uri: options.redirectUri,
    },
    options.fetchImpl,
  );

  const claims = payload.access_token ? decodeJwtHint(payload.access_token) : null;
  const accountHint = claims?.account ?? options.config?.mailbox ?? null;

  await upsertTokenRow(env, options.providerId, {
    mode: 'delegated',
    accessToken: payload.access_token!,
    refreshToken: payload.refresh_token ?? null,
    expiresIn: expiresInOf(payload),
    scope: payload.scope ?? DELEGATED_SCOPES.join(' '),
    accountHint,
  });

  return { accountHint, scope: payload.scope ?? DELEGATED_SCOPES.join(' ') };
}

/**
 * Reads the display claims (`preferred_username`, `tid`) from a JWT.
 *
 * The payload is used for DISPLAY ONLY — never for an authorization decision
 * (the signature was already validated by Microsoft over TLS, and every
 * security-relevant check goes through the Graph API instead).
 */
export function decodeJwtHint(
  token: string,
): { account: string | null; tid: string | null } | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const json = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as Record<
      string,
      unknown
    >;
    const account =
      (typeof json.preferred_username === 'string' && json.preferred_username) ||
      (typeof json.upn === 'string' && json.upn) ||
      (typeof json.email === 'string' && json.email) ||
      null;
    const tid = typeof json.tid === 'string' ? json.tid : null;
    return account || tid ? { account, tid } : null;
  } catch {
    return null;
  }
}

export async function revokeMicrosoftTokens(env: Env, providerId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM provider_oauth_tokens WHERE provider_id = ?`)
    .bind(providerId)
    .run();
}

export async function getStoredTokenMeta(
  env: Env,
  providerId: string,
): Promise<{
  mode: string;
  expiresAt: string;
  scope: string | null;
  accountHint: string | null;
  revokedAt: string | null;
} | null> {
  return env.DB.prepare(
    `SELECT mode, expires_at AS expiresAt, scope, account_hint AS accountHint, revoked_at AS revokedAt
       FROM provider_oauth_tokens WHERE provider_id = ?`,
  )
    .bind(providerId)
    .first();
}

// ---------------------------------------------------------------------------
// OAuth state (single-use, bound to the administrator who started the flow)
// ---------------------------------------------------------------------------

const STATE_TTL_MS = 10 * 60 * 1000;

export async function createOAuthState(
  env: Env,
  input: { providerId: string; userId: string },
): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let state = '';
  for (const byte of bytes) state += byte.toString(16).padStart(2, '0');

  await env.DB.prepare(
    `INSERT INTO oauth_states (state, provider_id, user_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(
      state,
      input.providerId,
      input.userId,
      new Date(Date.now() + STATE_TTL_MS).toISOString(),
      new Date().toISOString(),
    )
    .run();

  return state;
}

/**
 * Validates and consumes an OAuth state value.
 * Single-use: a replayed callback fails even if the state has not expired.
 */
export async function consumeOAuthState(
  env: Env,
  state: string,
): Promise<{ providerId: string; userId: string } | null> {
  const row = await env.DB.prepare(
    `SELECT provider_id, user_id, expires_at FROM oauth_states WHERE state = ?`,
  )
    .bind(state)
    .first<{ provider_id: string; user_id: string; expires_at: string }>();

  // Always delete: an attacker-supplied state must not accumulate rows either.
  await env.DB.prepare(`DELETE FROM oauth_states WHERE state = ?`).bind(state).run();

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  return { providerId: row.provider_id, userId: row.user_id };
}

/** Housekeeping: expired states are purged by the cleanup cron. */
export async function purgeExpiredOAuthStates(env: Env): Promise<number> {
  const result = await env.DB.prepare(`DELETE FROM oauth_states WHERE expires_at <= ?`)
    .bind(new Date().toISOString())
    .run();
  return result.meta.changes ?? 0;
}
