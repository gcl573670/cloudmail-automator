-- CloudMail Automator - 0004 providers, usage, delivery events, webhooks

CREATE TABLE IF NOT EXISTS providers (
  id                  TEXT PRIMARY KEY,
  slug                TEXT NOT NULL,
  name                TEXT NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 0,
  priority            INTEGER NOT NULL DEFAULT 100,
  config              TEXT NOT NULL DEFAULT '{}',
  secret_ref          TEXT,
  daily_limit         INTEGER,
  monthly_limit       INTEGER,
  rate_limit_per_minute INTEGER,
  health_status       TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unhealthy', 'disabled')),
  last_health_at      TEXT,
  last_health_detail  TEXT,
  last_error          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_providers_slug ON providers (slug);
CREATE INDEX IF NOT EXISTS idx_providers_enabled ON providers (enabled, priority);

CREATE TABLE IF NOT EXISTS provider_usage (
  id           TEXT PRIMARY KEY,
  provider_id  TEXT NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
  usage_day    TEXT NOT NULL,
  sent_count   INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  bounce_count INTEGER NOT NULL DEFAULT 0,
  complaint_count INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_provider_day ON provider_usage (provider_id, usage_day);
CREATE INDEX IF NOT EXISTS idx_usage_day ON provider_usage (usage_day);

CREATE TABLE IF NOT EXISTS delivery_logs (
  id                    TEXT PRIMARY KEY,
  campaign_recipient_id TEXT REFERENCES campaign_recipients (id) ON DELETE SET NULL,
  campaign_id           TEXT REFERENCES campaigns (id) ON DELETE SET NULL,
  provider_id           TEXT REFERENCES providers (id) ON DELETE SET NULL,
  event                 TEXT NOT NULL
                          CHECK (event IN ('accepted', 'delivered', 'bounce', 'complaint',
                                           'deferred', 'failed', 'open', 'click', 'unsubscribe')),
  message_id            TEXT,
  recipient_email       TEXT,
  detail                TEXT,
  occurred_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  raw                   TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_delivery_campaign ON delivery_logs (campaign_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_recipient ON delivery_logs (campaign_recipient_id);
CREATE INDEX IF NOT EXISTS idx_delivery_event ON delivery_logs (event, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_message ON delivery_logs (message_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  id              TEXT PRIMARY KEY,
  provider        TEXT NOT NULL,
  event_key       TEXT NOT NULL,
  payload         TEXT NOT NULL DEFAULT '{}',
  signature_valid INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'received'
                    CHECK (status IN ('received', 'processed', 'ignored', 'failed')),
  error           TEXT,
  received_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at    TEXT
);

-- Webhook idempotency: replayed provider callbacks are recorded once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_key ON webhook_events (provider, event_key);
CREATE INDEX IF NOT EXISTS idx_webhook_status ON webhook_events (status, received_at);
