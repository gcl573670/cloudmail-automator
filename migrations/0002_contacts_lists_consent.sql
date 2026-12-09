-- CloudMail Automator - 0002 contacts, lists, consent and suppression

CREATE TABLE IF NOT EXISTS contacts (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL,
  normalized_email TEXT NOT NULL,
  first_name      TEXT,
  last_name       TEXT,
  company         TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'subscribed', 'unsubscribed', 'bounced', 'complained')),
  tags            TEXT NOT NULL DEFAULT '[]',
  custom_fields   TEXT NOT NULL DEFAULT '{}',
  source          TEXT,
  consent_at      TEXT,
  consent_source  TEXT,
  consent_ip      TEXT,
  subscribed_at   TEXT,
  unsubscribed_at TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Case-insensitive uniqueness: one row per address, whatever the casing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_email ON contacts (normalized_email);
CREATE INDEX IF NOT EXISTS idx_contacts_status ON contacts (status);
CREATE INDEX IF NOT EXISTS idx_contacts_created ON contacts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts (company);

CREATE TABLE IF NOT EXISTS email_lists (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_lists_name ON email_lists (lower(name));

CREATE TABLE IF NOT EXISTS list_members (
  list_id    TEXT NOT NULL REFERENCES email_lists (id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  added_by   TEXT,
  PRIMARY KEY (list_id, contact_id)
);

CREATE INDEX IF NOT EXISTS idx_members_contact ON list_members (contact_id);
CREATE INDEX IF NOT EXISTS idx_members_list ON list_members (list_id);

CREATE TABLE IF NOT EXISTS consent_records (
  id         TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  action     TEXT NOT NULL CHECK (action IN ('subscribed', 'unsubscribed', 'reconfirmed', 'suppressed')),
  source     TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  details    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_consent_contact ON consent_records (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_consent_action ON consent_records (action, created_at DESC);

CREATE TABLE IF NOT EXISTS suppressions (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  reason     TEXT NOT NULL
               CHECK (reason IN ('unsubscribe', 'hard_bounce', 'complaint', 'manual', 'spam_report')),
  contact_id TEXT REFERENCES contacts (id) ON DELETE SET NULL,
  source     TEXT,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- One suppression row per address: re-importing a CSV can never resurrect it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_suppressions_email ON suppressions (email);
CREATE INDEX IF NOT EXISTS idx_suppressions_reason ON suppressions (reason, created_at DESC);
