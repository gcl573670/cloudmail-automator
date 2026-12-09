# Deployment

Cloudflare Workers free plan target: D1 + R2 + KV + static assets, one Worker,
no external services except cron-job.org and the email providers themselves.

> **No deployment has been performed from this repository.** The workflow
> self-skips with a warning when Cloudflare credentials are absent, so CI can
> never pretend a deploy happened.

---

## 1. One-time Cloudflare provisioning

```bash
# Authenticate (opens a browser)
npx wrangler login

# D1 database — copy the printed database_id into wrangler.toml
npx wrangler d1 create cloudmail_db

# R2 bucket (free tier: 10 GB)
npx wrangler r2 bucket create cloudmail-assets

# KV namespace for low-frequency runtime flags
npx wrangler kv namespace create FLAGS
```

Update `wrangler.toml`:

- `d1_databases[0].database_id` ← the id printed above
- `kv_namespaces[0].id` ← the namespace id
- `vars.APP_URL` ← `https://cloudmail-automator.<your-subdomain>.workers.dev`

Apply the schema:

```bash
npm run db:migrate:local   # local (Miniflare) — also used by the test suite
npm run db:migrate:remote  # production
```

Migrations are idempotent where possible (`IF NOT EXISTS`); `0008` contains
`ALTER TABLE` statements and is applied exactly once by wrangler.

## 2. Secrets

Never commit secrets. Set them with `wrangler secret put <NAME>` (or the
dashboard → Workers → Settings → Variables and Secrets):

| Secret                                                                 | Required        | Purpose                                                         |
| ---------------------------------------------------------------------- | --------------- | --------------------------------------------------------------- |
| `SESSION_SECRET`                                                       | yes             | Signs session cookies, CSRF tokens, unsubscribe tokens          |
| `CRON_SECRET`                                                          | yes             | Bearer token for `/api/cron/*`                                  |
| `SETUP_ADMIN_TOKEN`                                                    | yes (first run) | Gates creation of the first administrator                       |
| `BREVO_API_KEY`                                                        | per provider    | Provider credential — see docs/PROVIDERS.md                     |
| `MAILJET_API_KEY` / `MAILJET_SECRET_KEY`                               | per provider    | Mailjet API + webhook secret                                    |
| `RESEND_API_KEY`, `SMTP2GO_API_KEY`                                    | per provider    | Provider credentials                                            |
| `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY`, `AWS_SES_REGION` | optional        | Amazon SES (paid)                                               |
| `MS_CLIENT_ID`, `MS_CLIENT_SECRET`                                     | optional        | Entra app for Microsoft 365 Graph/OAuth — see docs/MICROSOFT.md |
| `MS_SMTP_USERNAME`, `MS_SMTP_PASSWORD`                                 | optional        | Microsoft 365 SMTP AUTH transport credentials                   |
| `BREVO_WEBHOOK_SECRET`                                                 | optional        | Verifies Brevo delivery webhooks                                |

Generate strong values:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Provider credentials are **never** accepted through the dashboard: the UI only
ever shows `secretRef` (the secret's name) and `hasCredential` (present/absent).

## 3. Build & deploy

```bash
npm install --legacy-peer-deps
npm run typecheck && npm run lint && npm run test:all
npm run build          # dashboard → apps/dashboard/dist (served by the Worker)
npm run deploy         # wrangler deploy
```

`wrangler.toml` serves `apps/dashboard/dist` as static assets with SPA
fallback, and routes only `/api/*` (plus `/u/*`) through the Worker.

## 4. GitHub Actions

| Workflow       | Trigger            | What it does                                                                                                                                                                            |
| -------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test.yml`     | push / PR          | `npm ci --legacy-peer-deps`, typecheck, lint, worker tests, dashboard tests, `wrangler deploy --dry-run`                                                                                |
| `deploy.yml`   | push to `main`     | typecheck → worker tests → build → **skips with a warning if Cloudflare secrets are missing** → remote D1 migrations → deploy → push Worker secrets that exist in the repo secret store |
| `security.yml` | push / PR / weekly | `npm audit`, gitleaks secret scan                                                                                                                                                       |

Repository secrets to configure for deployment:

- `CLOUDFLARE_API_TOKEN` — scoped to _Workers Scripts:Edit_, _D1:Edit_,
  _R2:Edit_, _Workers KV:Edit_
- `CLOUDFLARE_ACCOUNT_ID`
- `SESSION_SECRET`, `CRON_SECRET`, `SETUP_ADMIN_TOKEN`
  (optional: provider credentials — they are pushed only if present)

## 5. First run

1. Visit `https://<your-worker>/` → setup page.
2. Provide `SETUP_ADMIN_TOKEN`, an admin email and a strong password
   (PBKDF2-SHA256, 100,000 iterations — the Workers runtime maximum).
3. Add a provider credential (`wrangler secret put BREVO_API_KEY`), enable the
   provider in **Providers**, set its **local daily limit** to match your
   account tier — until you do, its verified capacity is `0`.
4. Optional — Microsoft 365: register an Entra app, set `MS_CLIENT_ID` /
   `MS_CLIENT_SECRET`, configure the provider row, connect the account, run
   **Run verification** and only then enable it. The redirect URI must be
   `https://<your-worker>/api/providers/microsoft/callback`. Full walkthrough:
   docs/MICROSOFT.md.
5. Configure cron (docs/CRON.md).
6. Rotate and then remove `SETUP_ADMIN_TOKEN` once the admin exists.

## 6. Free-plan operational limits

- **10 ms CPU per request** — PBKDF2 runs at 100k iterations (~3 ms, also the
  runtime's hard iteration cap);
  cron batches are small (`PROCESS_BATCH_SIZE = 25`).
- **D1** — the durable queue, rate limiter and audit log all live here;
  strong consistency, no extra bindings.
- **KV** — only low-frequency flags; never hot data (KV is eventually
  consistent, which is why rate limiting uses D1 instead).
- **R2** — template assets (logos, images) up to 2 MB per object.

## 7. Rollback

```bash
npx wrangler rollback          # previous Worker version
npm run db:migrate:remote      # never needed for rollback: migrations are additive
```

Dashboard assets deploy together with the Worker, so rolling back the Worker
also rolls back the UI.
