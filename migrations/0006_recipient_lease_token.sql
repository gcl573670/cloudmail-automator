-- CloudMail Automator - 0006 delivery lease token
-- `lease_until` holds the expiry timestamp (used for reclaiming abandoned
-- work); `lease_token` identifies which invocation currently owns the row so
-- two concurrent Workers can never both believe they claimed it.

ALTER TABLE campaign_recipients ADD COLUMN lease_token TEXT;

CREATE INDEX IF NOT EXISTS idx_recipients_lease ON campaign_recipients (lease_until);
