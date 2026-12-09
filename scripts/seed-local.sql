-- CloudMail Automator - local development seed data
--
-- Run with:  npm run db:seed:local
-- (wrangler d1 execute cloudmail_db --local --file ./scripts/seed-local.sql)
--
-- Safe to re-run: every statement uses fixed ids with INSERT OR IGNORE.
-- It seeds ONLY demo audience/template data — never an administrator account
-- (accounts are created through the gated setup endpoint so the password is
-- properly PBKDF2-hashed) and never a provider credential.

-- --- Demo mailing list -------------------------------------------------------
INSERT OR IGNORE INTO email_lists (id, name, description, created_at, updated_at)
VALUES (
  'list_demo_newsletter',
  'Demo Newsletter',
  'Sample audience created by scripts/seed-local.sql',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

-- --- Demo contacts (documented consent, subscribed) --------------------------
INSERT OR IGNORE INTO contacts
  (id, email, normalized_email, first_name, last_name, company, status, tags,
   custom_fields, source, consent_at, consent_source, consent_ip,
   subscribed_at, created_at, updated_at)
VALUES
  ('contact_demo_ada', 'ada@example.test', 'ada@example.test', 'Ada', 'Lovelace',
   'Analytical Engines', 'subscribed', '["demo"]', '{}', 'seed',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'seed_local', '127.0.0.1',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO contacts
  (id, email, normalized_email, first_name, last_name, company, status, tags,
   custom_fields, source, consent_at, consent_source, consent_ip,
   subscribed_at, created_at, updated_at)
VALUES
  ('contact_demo_grace', 'grace@example.test', 'grace@example.test', 'Grace',
   'Hopper', 'Navy', 'subscribed', '["demo"]', '{}', 'seed',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'seed_local', '127.0.0.1',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- A pending contact: imported without confirmed consent, so it is NEVER emailed.
INSERT OR IGNORE INTO contacts
  (id, email, normalized_email, first_name, last_name, company, status, tags,
   custom_fields, source, consent_at, consent_source, consent_ip,
   subscribed_at, created_at, updated_at)
VALUES
  ('contact_demo_pending', 'pending@example.test', 'pending@example.test',
   'Pending', 'Contact', NULL, 'pending', '[]', '{}', 'seed',
   NULL, NULL, NULL, NULL,
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- --- List membership ---------------------------------------------------------
INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at, added_by)
VALUES ('list_demo_newsletter', 'contact_demo_ada', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);

INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at, added_by)
VALUES ('list_demo_newsletter', 'contact_demo_grace', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);

INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at, added_by)
VALUES ('list_demo_newsletter', 'contact_demo_pending', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL);

-- --- Demo template (valid: contains an unsubscribe link) ---------------------
INSERT OR IGNORE INTO templates
  (id, name, description, category, subject, html, text, variables, created_by,
   created_at, updated_at)
VALUES (
  'template_demo_welcome',
  'Demo welcome email',
  'Sample template created by scripts/seed-local.sql',
  'general',
  'Welcome to the newsletter, {{first_name}}',
  '<html><body style="font-family:Arial,sans-serif">
  <p>Hi {{first_name}},</p>
  <p>Thanks for joining {{list_name}}. We are glad to have you on board.</p>
  <p>Company: {{company}}</p>
  <hr />
  <p style="font-size:12px;color:#888">
    You received this email because you subscribed at {{campaign_name}}.
    <a href="{{unsubscribe_url}}">Unsubscribe</a>
  </p>
</body></html>',
  'Hi {{first_name}},

Thanks for joining {{list_name}}.

--
Unsubscribe: {{unsubscribe_url}}',
  '["first_name","last_name","email","company","list_name","campaign_name","unsubscribe_url"]',
  NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

-- --- Note --------------------------------------------------------------------
-- Providers are seeded by migrations/0007_seed_providers.sql, all DISABLED
-- with daily_limit = NULL (zero verified capacity) until you enable one and
-- configure its local safety limit in the dashboard.
