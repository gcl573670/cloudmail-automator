-- CloudMail Automator - 0009 Microsoft 365 / Outlook provider
--
-- Microsoft is a fundamentally different kind of provider:
--
--   * credentials come from OAuth 2.0 (Graph) or SMTP AUTH, and OAuth access
--     tokens are short-lived, so they are stored encrypted in D1 and refreshed
--     at runtime instead of living in a Worker secret;
--   * the three account types (Outlook.com personal, Microsoft 365 Personal,
--     Microsoft 365 Business / Exchange Online) publish DIFFERENT limits, so
--     the account type is part of the provider configuration and each type
--     carries its own documented reference limits;
--   * reference limits are never capacity: `daily_limit` stays NULL until an
--     operator sets a local safety limit, exactly like every other provider.
--
-- New provider columns:
--   throttle_until / throttle_reason : provider-specific throttle windows
--     (Microsoft throttles at 30 msgs/min and enforces daily/policy holds).
--     An enforcement hold (`policy_blocked`, `quota_exceeded`) is recorded
--     here so the router stops ALL Microsoft accounts for the window instead
--     of rotating to another Microsoft account to continue sending.
--   verified_at : when the pre-activation verification checklist last passed.

ALTER TABLE providers ADD COLUMN throttle_until TEXT;
ALTER TABLE providers ADD COLUMN throttle_reason TEXT;
ALTER TABLE providers ADD COLUMN verified_at TEXT;

-- Encrypted OAuth token storage. Tokens are encrypted with AES-GCM using a
-- key derived from SESSION_SECRET (see src/microsoft/crypto.ts); a database
-- dump alone can never be replayed as a live Microsoft session.
CREATE TABLE IF NOT EXISTS provider_oauth_tokens (
  provider_id        TEXT PRIMARY KEY REFERENCES providers (id) ON DELETE CASCADE,
  mode               TEXT NOT NULL CHECK (mode IN ('delegated', 'app')),
  access_token_enc   TEXT NOT NULL,
  refresh_token_enc  TEXT,
  expires_at         TEXT NOT NULL,
  scope              TEXT,
  account_hint       TEXT,
  revoked_at         TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Short-lived, single-use OAuth state values. The state binds the callback to
-- the administrator who started it (CSRF protection for the redirect) and
-- expires after 10 minutes.
CREATE TABLE IF NOT EXISTS oauth_states (
  state        TEXT PRIMARY KEY,
  provider_id  TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at);

-- Campaign purpose: what the campaign is for. This decides which providers
-- may carry it — `marketing` campaigns (newsletters) never route through
-- Microsoft 365, whose acceptable-use policy covers correspondence and
-- business notifications. Existing rows default to the CONSERVATIVE value,
-- so no pre-existing campaign can silently become a marketing send through
-- a provider that forbids it.
ALTER TABLE campaigns ADD COLUMN purpose TEXT NOT NULL DEFAULT 'marketing';

-- Seed the Microsoft provider row: DISABLED, no daily limit (unknown
-- capacity), and a conservative default message-rate throttle matching the
-- documented Exchange Online limit of 30 messages per minute. The rate limit
-- is provider-specific throttling, not a quota: it is enforced per minute on
-- every send attempt and can be tuned by the operator.
INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_microsoft', 'microsoft', 'Microsoft 365 / Outlook', 0, 50, '{}', 'MS_CLIENT_ID',
   NULL, NULL, 30, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
