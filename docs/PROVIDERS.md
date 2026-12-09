# Providers

Every provider is an adapter (`src/email/adapters/*`) that translates one
provider-neutral message into one HTTP call, classifies failures as
**permanent** (never retried) or **temporary** (retried with backoff), and
reports quota information together with its provenance.

Adapters are tested against **mocked HTTP responses only** — the test suite
never performs a real send.

---

## Supported providers

| Slug        | Adapter                           | Send endpoint                                                      | Health check              | Credential secret(s)                                                                       |
| ----------- | --------------------------------- | ------------------------------------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------ |
| `brevo`     | Brevo (Sendinblue)                | `POST https://api.brevo.com/v3/smtp/email`                         | `GET /v3/account`         | `BREVO_API_KEY`                                                                            |
| `resend`    | Resend                            | `POST https://api.resend.com/emails`                               | `GET /api-keys`            | `RESEND_API_KEY`                                                                           |
| `mailjet`   | Mailjet                           | `POST https://api.mailjet.com/v3.1/send`                           | `GET /v3/account`         | `MAILJET_API_KEY`, `MAILJET_SECRET_KEY`                                                    |
| `smtp2go`   | SMTP2GO                           | `POST https://api.smtp2go.com/v3/send/email`                       | account endpoint          | `SMTP2GO_API_KEY`                                                                          |
| `ses`       | Amazon SES (v2, SigV4)            | `POST …/v2/email/outbound-emails`                                  | `GET /v2/email/account`   | `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY` (+ region var)                        |
| `microsoft` | Microsoft 365 (Graph / SMTP AUTH) | `POST https://graph.microsoft.com/v1.0/me/sendMail` or SMTP `DATA` | Graph `/me`, or SMTP AUTH | `MS_CLIENT_ID`, `MS_CLIENT_SECRET` (Graph) · `MS_SMTP_USERNAME`, `MS_SMTP_PASSWORD` (SMTP) |

All six rows are seeded disabled with `daily_limit = NULL` (`migrations/0007_seed_providers.sql`
and `migrations/0009_microsoft_provider.sql`).

### Microsoft 365 is different

Microsoft is the one provider with extra activation rules — read
**[docs/MICROSOFT.md](./MICROSOFT.md)** before enabling it. In short:

- **Purpose gating** — campaigns carry a `purpose`
  (`marketing` | `transactional`, default `marketing`). `marketing` campaigns
  are never routed through Microsoft 365; only `supportsBulkMarketing`
  providers (the other five) may carry them.
- **Pre-activation verification** — `POST /api/providers/:id/verify` must pass
  (within 30 days) before `enabled: true` is accepted; changing the identity
  voids it.
- **No account rotation** — Microsoft accounts share one aggregate ceiling and
  an enforcement hold on any of them pauses all of them.
- **Reference limits ≠ capacity** — the documented 10,000 / 5,000 / unpublished
  daily figures are shown as `referenceLimits` context and never counted in
  `verifiedCapacity`; set a local `dailyLimit` to count capacity.

## Enabling a provider

1. Store the credential: `npx wrangler secret put BREVO_API_KEY`
   (never through the dashboard — the API only exposes `secretRef` and
   `hasCredential`).
2. In the dashboard (**Providers**) or via `PATCH /api/providers/:id`:
   - `enabled: true`
   - `priority` — lower number is used first; priorities must be unique
   - `dailyLimit` — your local safety limit for this account tier
   - `rateLimitPerMinute` — optional per-minute throttle
3. Verify with **Run health check** (`POST /api/providers/:id/health`).

Microsoft additionally requires `POST /api/providers/:id/verify` to have passed
in the last 30 days before `enabled: true` is accepted (HTTP 409,
`details.code = "requiresVerification"`) — see
[docs/MICROSOFT.md](./MICROSOFT.md).

## Quota philosophy: unknown capacity is zero capacity

`GET /api/providers/capacity` returns:

- `targetDailyLimit` / `maxDailyLimit` — your configured goals
- `verifiedCapacity` — sum of _configured_ provider limits still available
  today
- `shortfall` — `max(0, target − verifiedCapacity)`; the dashboard shows it
  prominently
- per-provider `availableToday`, `remainingToday`, `capacitySource` ∈
  `{local_limit, documented_quota, unknown}` and human-readable `notes`
- Microsoft rows additionally expose `referenceLimits` (documented figures for
  the account type — context only, never counted) plus `throttleUntil` /
  `throttleReason`, and the report carries `microsoftAggregate`
  (`configuredCeiling`, `remaining`, `holdActive`, `holdReason`) for all
  enabled Microsoft accounts combined

Rules enforced by `src/email/capacity.ts`:

- A provider with **no configured daily limit contributes 0** — an unknown
  quota is never treated as available capacity.
- Disabled providers, providers without credentials and providers marked
  `unhealthy` contribute 0.
- `usedToday` comes from `provider_usage` rows written on **actual accepted
  sends only** — never estimates, never scheduled intent.
- The dispatcher skips a provider whose configured daily capacity is
  exhausted, so the queue simply waits for the next day rather than failing.

Free-tier plans change over time: **set `dailyLimit` to the number your
account actually has**, and keep it below the provider's published limit —
the platform deliberately does not guess.

## Failure classification

| Class     | Examples                                                           | Behaviour                                                                                                                      |
| --------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Permanent | invalid address, rejected content, auth failure, bad sender domain | recipient marked `failed` immediately, never retried                                                                           |
| Temporary | 429 rate limit, 5xx, network timeout                               | recipient returns to `pending` with exponential backoff + jitter (capped at 15 min), up to `MAX_DELIVERY_ATTEMPTS` (default 4) |
| Quota     | daily capacity exhausted for all providers                         | queue pauses (`stoppedReason: daily_limit_reached`), recipients untouched, resume automatically after the daily reset          |

`retry-after` hints from providers are honoured when present (capped).

## Webhooks (delivery events)

Only Brevo and Mailjet ship webhook adapters out of the box:

- `POST /api/webhooks/brevo` — `X-Signature` = HMAC-SHA256(raw body, `BREVO_WEBHOOK_SECRET`)
- `POST /api/webhooks/mailjet` — `mj-signature` = SHA-256(`timestamp.secret`), `MAILJET_WEBHOOK_SECRET`

Fail-closed: no secret configured or signature mismatch → `401`, event never
applied. Valid events are stored raw and applied later by the **reconcile**
cron, idempotent on `(provider, event_key)`. Processed events drive:
`delivered` counts, hard bounces → contact `bounced` + permanent suppression,
complaints → suppression, unsubscribes → consent + suppression.

Point each provider's webhook at `https://<your-worker>/api/webhooks/<slug>`
and enable the events you care about (delivery, bounce, spam/complaint,
unsubscribe).

## Amazon SES (optional, paid)

- Signed with SigV4 (`src/email/adapters/sigv4.ts`); requires region config
  and verified sender identities in AWS.
- Usage is billed by AWS — set `monthlyBudgetUsd` / `costAlertThresholdUsd`
  in **Settings** if you enable it.
- Kept at priority 90 so free-tier providers are always preferred.
