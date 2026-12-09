-- CloudMail Automator - 0008 cron duplicate bookkeeping
--
-- A duplicated schedule tick (cron-job.org retries, manual re-fires) must not
-- overwrite the status of the run that actually happened, so duplicate
-- invocations are counted on the original execution row instead.

ALTER TABLE cron_executions ADD COLUMN duplicate_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cron_executions ADD COLUMN last_duplicate_at TEXT;
