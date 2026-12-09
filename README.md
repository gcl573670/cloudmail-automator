# CloudMail Automator

Serverless, free-tier-oriented email campaign management platform.
GitHub + Cloudflare Workers (D1 / R2 / KV) + React dashboard + cron-job.org.

Designed for **3,000 emails/day** (hard-capped, expandable to 6,000) without ever
bypassing a provider's quota: the capacity engine reports the _verified_ number
and the shortfall instead of promising volume no configuration supports.

---

## What it does

| Area                 | Behaviour                                                                                                                                                                                 |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contacts & lists     | CSV import with column mapping, consent recording, per-list membership, export                                                                                                            |
| Consent & compliance | One-click unsubscribe (RFC 8058), `List-Unsubscribe` headers, global suppression list, append-only consent trail                                                                          |
| Templates            | Sanitised HTML, variable rendering (`{{first_name}}`…), validation (unsubscribe link required), live preview                                                                              |
| Campaigns            | draft → scheduled → queued → processing → completed, pause/resume/cancel, test send, per-recipient results                                                                                |
| Delivery             | Durable queue **in D1** (`campaign_recipients`), leases, exponential backoff with jitter, permanent-vs-temporary failure classification                                                   |
| Providers            | Brevo, Resend, Mailjet, SMTP2GO, optional Amazon SES, optional Microsoft 365 (Graph API / SMTP AUTH) — real documented APIs, mocked in tests (never a real send)                          |
| Microsoft 365        | OAuth 2.0 connection + token refresh, pre-activation verification, per-account-type reference limits, enforcement holds, **no account rotation**, marketing sends never routed through it |
| Quotas               | Per-provider daily/monthly limits, per-minute throttling, emergency stop, global pause, sending window                                                                                    |
| Cron                 | `POST /api/cron/{dispatch,process,reconcile,cleanup}` + `GET /api/health`, Bearer auth, idempotent per schedule bucket                                                                    |
| Security             | PBKDF2-SHA256 passwords, hashed session ids, CSRF tokens, D1-backed rate limiting, audit log, no secrets in git                                                                           |
| Dashboard            | React 19 + Vite + Tailwind, hash router, served from the same Worker as static assets                                                                                                     |

## Repository layout

```
migrations/            D1 migrations (0001 … 0009), applied with wrangler
src/
  api/                 Hono routers (auth, contacts, campaigns, cron, …)
  campaigns/           Campaign repository + execution engine
  compliance/          Consent, suppression, unsubscribe, webhook processing
  contacts/             Contact repository, CSV parsing, import
  cron/                Cron auth guards and the four scheduled jobs
  database/            Query helpers, settings, SQL statement splitter
  email/               Provider adapters, dispatcher, capacity engine
  microsoft/           Microsoft 365 account types, OAuth tokens, SMTP, verification
  security/            Passwords, sessions, CSRF, rate limiting, audit
  templates/           Renderer, sanitiser, validator, repository
  index.ts             Worker entry point
apps/dashboard/        React dashboard (Vite, Tailwind)
tests/workers/         Integration tests against the real Worker + D1 (mocked providers)
docs/                  API.md, DEPLOYMENT.md, SECURITY.md, PROVIDERS.md, MICROSOFT.md, CRON.md
.github/workflows/     test.yml, deploy.yml, security.yml
```

## Quick start (local)

```bash
npm install --legacy-peer-deps

# 1. local D1 schema
npm run db:migrate:local

# 2. optional local seed (admin-less demo data; see scripts/seed-local.sql)
npm run db:seed:local

# 3. run the Worker (reads .dev.vars for local secrets — copy .env.example)
npm run dev

# 4. in a second terminal: dashboard with hot reload
npm run dev --workspace @cloudmail/dashboard
```

Open the dashboard, complete first-run setup (one administrator, gated by
`SETUP_ADMIN_TOKEN`), then add a provider credential with
`npx wrangler secret put BREVO_API_KEY`.

### Verification commands

```bash
npm run typecheck      # src + tests + dashboard
npm run lint           # eslint
npm run test:workers   # 116 integration tests (real Worker + D1, mocked providers)
npm run test:dashboard # dashboard unit tests
npm run build          # production dashboard build
```

## Documentation

| Document                                 | Contents                                              |
| ---------------------------------------- | ----------------------------------------------------- |
| [docs/API.md](docs/API.md)               | Full HTTP contract for every endpoint                 |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Cloudflare setup, secrets, GitHub Actions             |
| [docs/SECURITY.md](docs/SECURITY.md)     | Threat model, password hashing, sessions, rate limits |
| [docs/PROVIDERS.md](docs/PROVIDERS.md)   | Adapter configuration and quota handling              |
| [docs/MICROSOFT.md](docs/MICROSOFT.md)   | Microsoft 365 setup, account types, verification      |
| [docs/CRON.md](docs/CRON.md)             | cron-job.org schedule setup                           |

## Operating principles

- **Never bypass a provider quota.** Unknown limits count as _zero_ capacity.
- **Never auto-subscribe an import.** Without documented consent a contact is
  `pending` and is never emailed.
- **Never resume a suppressed address.** Suppression outranks every other
  signal, including consent and admin overrides (except an audited removal of
  a _soft_ reason such as `manual`).
- **Report shortfalls honestly.** `GET /api/providers/capacity` returns
  `verifiedCapacity` and `shortfall`, not the configured target.
- **Microsoft 365 stays in its lane.** It carries correspondence and business
  notifications only — `purpose = marketing` campaigns never route through it,
  its documented daily limits are shown as reference limits (never as
  capacity), it must pass verification before enabling, and Microsoft accounts
  are never rotated to get past a quota or an enforcement hold.

## License

UNLICENSED — private project.
