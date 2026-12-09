-- CloudMail Automator - 0007 seed the provider registry
--
-- One row per adapter the platform ships with. Every provider starts DISABLED
-- until an operator turns it on, and no quota is assumed: `daily_limit` stays
-- NULL (unknown), so these rows contribute ZERO verified capacity until a
-- human configures a local safety limit in the dashboard or via
-- PATCH /api/providers/:id. The capacity engine reports the resulting
-- shortfall instead of promising volume that no configuration supports.

INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_brevo', 'brevo', 'Brevo', 0, 10, '{}', 'BREVO_API_KEY',
   NULL, NULL, NULL, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_mailjet', 'mailjet', 'Mailjet', 0, 20, '{}', 'MAILJET_API_KEY',
   NULL, NULL, NULL, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_resend', 'resend', 'Resend', 0, 30, '{}', 'RESEND_API_KEY',
   NULL, NULL, NULL, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_smtp2go', 'smtp2go', 'SMTP2GO', 0, 40, '{}', 'SMTP2GO_API_KEY',
   NULL, NULL, NULL, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO providers
  (id, slug, name, enabled, priority, config, secret_ref, daily_limit, monthly_limit,
   rate_limit_per_minute, health_status, created_at, updated_at)
VALUES
  ('provider_ses', 'ses', 'Amazon SES (paid)', 0, 90, '{}', 'AWS_SES_ACCESS_KEY_ID',
   NULL, NULL, NULL, 'unknown',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
