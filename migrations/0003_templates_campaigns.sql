-- CloudMail Automator - 0003 templates, campaigns and the durable send queue

CREATE TABLE IF NOT EXISTS templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  category    TEXT NOT NULL DEFAULT 'general',
  subject     TEXT NOT NULL,
  html        TEXT NOT NULL,
  text        TEXT NOT NULL DEFAULT '',
  variables   TEXT NOT NULL DEFAULT '[]',
  created_by  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_templates_name ON templates (lower(name));
CREATE INDEX IF NOT EXISTS idx_templates_category ON templates (category);

CREATE TABLE IF NOT EXISTS campaigns (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  subject          TEXT NOT NULL,
  template_id      TEXT NOT NULL REFERENCES templates (id) ON DELETE RESTRICT,
  list_ids         TEXT NOT NULL DEFAULT '[]',
  sender_name      TEXT NOT NULL,
  sender_email     TEXT NOT NULL,
  reply_to         TEXT,
  status           TEXT NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'scheduled', 'queued', 'processing', 'paused',
                                       'completed', 'failed', 'cancelled')),
  scheduled_at     TEXT,
  started_at       TEXT,
  completed_at     TEXT,
  paused_at        TEXT,
  cancel_reason    TEXT,
  error_message    TEXT,
  idempotency_key  TEXT,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  sent_count       INTEGER NOT NULL DEFAULT 0,
  failed_count     INTEGER NOT NULL DEFAULT 0,
  skipped_count    INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_idem ON campaigns (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_campaigns_created ON campaigns (created_at DESC);

-- This table doubles as the durable job queue. Every row is one delivery
-- attempt target; the cron worker claims rows with an atomic UPDATE ... RETURNING
-- so a Worker restart can never lose or duplicate work.
CREATE TABLE IF NOT EXISTS campaign_recipients (
  id                  TEXT PRIMARY KEY,
  campaign_id         TEXT NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  contact_id          TEXT NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  email               TEXT NOT NULL,
  personalization     TEXT NOT NULL DEFAULT '{}',
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  skip_reason         TEXT,
  provider_id         TEXT,
  provider_message_id TEXT,
  attempt             INTEGER NOT NULL DEFAULT 0,
  max_attempts        INTEGER NOT NULL DEFAULT 4,
  next_attempt_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  lease_until         TEXT,
  last_error          TEXT,
  idempotency_key     TEXT NOT NULL,
  sent_at             TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Hard guarantee against duplicate delivery for the same campaign + recipient.
CREATE UNIQUE INDEX IF NOT EXISTS idx_recipients_unique ON campaign_recipients (campaign_id, contact_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recipients_idem ON campaign_recipients (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_recipients_claim
  ON campaign_recipients (status, next_attempt_at, lease_until);
CREATE INDEX IF NOT EXISTS idx_recipients_campaign_status
  ON campaign_recipients (campaign_id, status);
