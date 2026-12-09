-- CloudMail Automator - 0001 initial schema: identity, settings, audit
-- Applied with: npx wrangler d1 migrations apply cloudmail_db --local|--remote
--
-- Style rules for every migration in this project:
--   * ASCII only (non-ASCII comments break the local D1 statement splitter)
--   * one statement per semicolon, no CREATE TRIGGER bodies
--   * timestamps are ISO-8601 UTC strings with milliseconds

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'operator')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until  TEXT,
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (lower(email));

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_token   TEXT NOT NULL,
  ip_address   TEXT,
  user_agent   TEXT,
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS system_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_by  TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            TEXT PRIMARY KEY,
  actor_user_id TEXT,
  actor_type    TEXT NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'system', 'cron', 'contact')),
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  metadata      TEXT NOT NULL DEFAULT '{}',
  ip_address    TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs (target_type, target_id);

CREATE TABLE IF NOT EXISTS cron_executions (
  id             TEXT PRIMARY KEY,
  endpoint       TEXT NOT NULL,
  run_key        TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'duplicate')),
  trigger_source TEXT,
  duration_ms    INTEGER,
  result         TEXT,
  error          TEXT,
  started_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at    TEXT
);

-- Guarantees cron idempotency: the same run_key can only ever be recorded once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_run_key ON cron_executions (endpoint, run_key);
CREATE INDEX IF NOT EXISTS idx_cron_started ON cron_executions (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_endpoint ON cron_executions (endpoint, started_at DESC);
