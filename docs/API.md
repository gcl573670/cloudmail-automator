# CloudMail Automator — HTTP API contract

Version 1. All routes are relative to the Worker origin.

## Conventions

### Response envelope

Every JSON response uses the same envelope:

```jsonc
// success
{ "ok": true, "data": { /* payload */ } }

// failure
{ "ok": false, "error": { "code": "validation_failed", "message": "Human readable text", "details": { } } }
```

`error.code` is one of: `bad_request`, `validation_failed`, `unauthorized`,
`forbidden`, `not_found`, `conflict`, `rate_limited`, `payload_too_large`,
`provider_error`, `quota_exceeded`, `internal_error`.

HTTP status always matches the error (`401`, `403`, `404`, `409`, `422`, `429`, …).

### Pagination

List endpoints accept `?page=1&pageSize=25` (defaults shown) and return:

```jsonc
{ "ok": true, "data": { "items": [], "total": 0, "page": 1, "pageSize": 25 } }
```

`pageSize` maximum is 200.

### Authentication

- Cookie-based session: `cm_session` (HttpOnly, SameSite=Lax).
- `GET /api/auth/me` returns `csrfToken`; send it back as the
  `x-csrf-token` header on **every** non-GET request.
- Missing/invalid session → `401 { code: "unauthorized" }`.
- Missing/invalid CSRF token → `403 { code: "forbidden" }`.

### Timestamps

All timestamps are ISO-8601 UTC strings with milliseconds
(`2026-12-08T10:00:00.000Z`). Dates used for quota buckets are `YYYY-MM-DD`.

---

## 1. Setup & authentication

### `GET /api/setup/status`

Public.

```jsonc
{ "ok": true, "data": { "needsSetup": true, "hasCronSecret": true } }
```

### `POST /api/setup`

Public, **only while no user exists**. Body:

```jsonc
{ "token": "<SETUP_ADMIN_TOKEN>", "email": "admin@example.com", "password": "…" }
```

Password rules: minimum 12 characters, must contain at least one letter and
one digit.

- Success `201` → `{ "ok": true, "data": { "user": {…}, "csrfToken": "…" } }`
- Already set up → `409 { code: "conflict" }`
- Bad token → `401 { code: "unauthorized" }`

### `POST /api/auth/login`

Public. Rate limited (5 attempts / 15 min per IP + per email).

```jsonc
{ "email": "admin@example.com", "password": "…" }
```

- Success `200` → `{ "ok": true, "data": { "user": UserObject, "csrfToken": "…" } }`
  and `Set-Cookie: cm_session=…`
- Failure `401 { code: "unauthorized", message: "Invalid email or password." }`
- After 10 consecutive failures the account is locked for 15 minutes
  (`429 { code: "rate_limited" }`).

`UserObject`:

```jsonc
{ "id": "uuid", "email": "…", "role": "admin", "status": "active",
  "lastLoginAt": "…" | null, "createdAt": "…" }
```

### `POST /api/auth/logout` (auth + CSRF)

Deletes the session, clears the cookie → `{ "ok": true, "data": { "loggedOut": true } }`

### `GET /api/auth/me` (auth)

```jsonc
{ "ok": true, "data": { "user": UserObject, "csrfToken": "…" } }
```

### `POST /api/auth/password` (auth + CSRF)

```jsonc
{ "currentPassword": "…", "newPassword": "…" }
```

Revokes all other sessions → `{ "ok": true, "data": { "revokedSessions": 2 } }`

---

## 2. Dashboard

### `GET /api/dashboard/stats` (auth)

```jsonc
{
  "ok": true,
  "data": {
    "contacts": { "total": 0, "active": 0, "unsubscribed": 0, "suppressed": 0, "pending": 0 },
    "lists": { "total": 0 },
    "campaigns": {
      "total": 0,
      "draft": 0,
      "scheduled": 0,
      "queued": 0,
      "processing": 0,
      "paused": 0,
      "completed": 0,
      "failed": 0,
      "cancelled": 0,
    },
    "sending": {
      "sentToday": 0,
      "sentThisMonth": 0,
      "delivered": 0,
      "bounced": 0,
      "complained": 0,
      "unsubscribed": 0,
    },
    "capacity": {
      "targetDailyLimit": 3000,
      "maxDailyLimit": 6000,
      "usedToday": 0,
      "remainingToday": 3000,
      "providers": [
        {
          "slug": "brevo",
          "name": "Brevo",
          "enabled": true,
          "healthStatus": "unknown",
          "sentToday": 0,
          "dailyLimit": null,
          "remainingToday": null,
          "estimatedCapacity": 0,
        },
      ],
    },
    "activity": [
      {
        "id": "uuid",
        "action": "campaign.completed",
        "actorType": "system",
        "targetType": "campaign",
        "targetId": "uuid",
        "metadata": {},
        "createdAt": "…",
      },
    ],
    "history": [{ "day": "2026-12-01", "sent": 0, "delivered": 0, "bounced": 0 }],
    "campaignPerformance": [
      {
        "campaignId": "uuid",
        "name": "…",
        "status": "completed",
        "sent": 0,
        "failed": 0,
        "delivered": 0,
        "bounced": 0,
      },
    ],
  },
}
```

`history` covers the last 30 days (gaps filled with zeros).

---

## 3. Contacts

### `GET /api/contacts` (auth)

Query: `search`, `status` (`pending|subscribed|unsubscribed|bounced|complained`),
`listId`, `tag`, `page`, `pageSize`, `sort` (`created_at|email|status`), `order` (`asc|desc`).

```jsonc
{ "ok": true, "data": { "items": [ {
    "id": "uuid", "email": "a@b.c", "firstName": null, "lastName": null,
    "company": null, "status": "subscribed", "tags": [], "customFields": {},
    "source": "csv_import", "consentAt": "…" | null, "consentSource": "…" | null,
    "subscribedAt": "…" | null, "unsubscribedAt": "…" | null,
    "suppressed": false, "suppressionReason": null,
    "lists": [ { "id": "uuid", "name": "Newsletter" } ],
    "createdAt": "…", "updatedAt": "…"
  } ], "total": 0, "page": 1, "pageSize": 25 } }
```

### `POST /api/contacts` (auth + CSRF)

```jsonc
{
  "email": "a@b.c",
  "firstName": "…",
  "lastName": "…",
  "company": "…",
  "tags": ["vip"],
  "customFields": { "city": "Berlin" },
  "listIds": ["uuid"],
  "consent": { "source": "manual", "confirmed": true },
}
```

- `consent.confirmed: false` (or omitted) creates the contact with status
  `pending` — **never** `subscribed`.
- Already subscribed address → `409 { code: "conflict" }`.
- Suppressed address → `409 { code: "conflict", details: { "suppressed": true, "reason": "unsubscribe" } }`.

Success `201` → `{ "ok": true, "data": { "contact": ContactObject } }`

### `GET /api/contacts/:id` (auth) → `{ "ok": true, "data": { "contact": ContactObject } }`

### `PATCH /api/contacts/:id` (auth + CSRF)

Any subset of `firstName, lastName, company, tags, customFields, status`.
Changing `status` to `subscribed` requires
`consent: { source, confirmed: true }` and writes a `consent_records` row.
Changing to `unsubscribed` writes a consent row and a suppression row.

### `DELETE /api/contacts/:id` (auth + CSRF)

Removes the contact. **Suppressions are kept** so the address stays blocked.

### `POST /api/contacts/import` (auth + CSRF)

`Content-Type: application/json`

```jsonc
{
  "listId": "uuid" | null,
  "csv": "email,first_name,last_name,company,consent_source\na@b.c,Ada,Lovelace,Acme,web_form",
  "columnMap": { "email": "email", "firstName": "first_name", "lastName": "last_name",
                 "company": "company", "tags": "tags", "consentSource": "consent_source" },
  "consent": { "source": "csv_import", "confirmed": true },
  "updateExisting": false
}
```

- CSV must contain an `email` column (mapped explicitly or detected).
- Rows are validated: invalid emails counted as `invalid`, duplicates inside
  the file or already in the DB counted as `duplicates`.
- Suppressed addresses are counted as `suppressed` and **never** resubscribed.
- If `consent.confirmed` is `false`, imported contacts become `pending`.

Response:

```jsonc
{
  "ok": true,
  "data": {
    "total": 100,
    "imported": 90,
    "updated": 0,
    "duplicates": 5,
    "suppressed": 3,
    "invalid": 2,
    "pending": 0,
    "subscribed": 90,
    "errors": [{ "line": 12, "email": "x", "reason": "invalid_email" }],
  },
}
```

Max CSV size: 5 MB.

### `GET /api/contacts/export` (auth)

Query: `listId`, `status`. Returns `text/csv` with
`email,first_name,last_name,company,status,tags,source,consent_at,created_at`.
Suppressed addresses are included but flagged with `suppression_reason`.

### `POST /api/contacts/:id/suppress` (auth + CSRF) `{ "reason": "manual", "detail": "…" }`

### `DELETE /api/contacts/:id/suppression` (auth + CSRF) — admin override, writes an audit log

---

## 4. Suppressions

- `GET /api/suppressions?search=&reason=&page=&pageSize=`
- `POST /api/suppressions` `{ "email": "…", "reason": "manual", "detail": "…" }`
- `DELETE /api/suppressions/:id`

```jsonc
{
  "ok": true,
  "data": {
    "items": [
      {
        "id": "uuid",
        "email": "…",
        "reason": "hard_bounce",
        "source": "webhook",
        "detail": null,
        "createdAt": "…",
      },
    ],
    "total": 0,
    "page": 1,
    "pageSize": 25,
  },
}
```

---

## 5. Lists

- `GET /api/lists` → items include `stats: { total, subscribed, pending, unsubscribed, suppressed }`
- `POST /api/lists` `{ "name": "…", "description": "…" }` → `201`
- `PATCH /api/lists/:id` `{ "name"?, "description"? }`
- `DELETE /api/lists/:id` (members removed, contacts kept)
- `GET /api/lists/:id/members?search=&status=&page=&pageSize=`
- `POST /api/lists/:id/members` `{ "contactIds": ["uuid", …] }` →
  `{ "ok": true, "data": { "added": 3, "alreadyMember": 1, "skippedSuppressed": 0 } }`
- `DELETE /api/lists/:id/members/:contactId`

---

## 6. Templates

`TemplateObject`:

```jsonc
{
  "id": "uuid",
  "name": "…",
  "description": "…",
  "category": "newsletter",
  "subject": "Hello {{first_name}}",
  "html": "<!doctype html>…",
  "text": "…",
  "variables": ["first_name", "email", "unsubscribe_url"],
  "createdAt": "…",
  "updatedAt": "…",
}
```

- `GET /api/templates?page=&pageSize=&search=&category=`
- `POST /api/templates` `{ name, description?, category?, subject, html, text? }`
- `GET /api/templates/:id`
- `PATCH /api/templates/:id`
- `DELETE /api/templates/:id` → `409` when a campaign references it
- `POST /api/templates/:id/duplicate` → `201`
- `POST /api/templates/validate` `{ subject, html, text? }` →

```jsonc
{
  "ok": true,
  "data": {
    "valid": false,
    "errors": [
      {
        "code": "missing_unsubscribe_link",
        "message": "Marketing templates must contain {{unsubscribe_url}}.",
        "location": "html",
      },
    ],
    "warnings": [{ "code": "missing_preheader", "message": "…", "location": "html" }],
    "variables": ["first_name", "email"],
  },
}
```

Error codes: `empty_html`, `unbalanced_tags`, `missing_unsubscribe_link`,
`unknown_variable`, `oversized` (> 100 KB), `missing_alt_text`.

- `POST /api/templates/preview` `{ subject?, html, text?, data? }` →

```jsonc
{
  "ok": true,
  "data": {
    "subject": "Hello Ada",
    "html": "…",
    "text": "…",
    "missingVariables": [],
    "truncated": false,
  },
}
```

Supported variables: `{{first_name}}`, `{{last_name}}`, `{{email}}`,
`{{company}}`, `{{unsubscribe_url}}`, `{{list_name}}`, `{{campaign_name}}`,
plus any key present in `customFields`.

---

## 7. Campaigns

`CampaignObject`:

```jsonc
{ "id": "uuid", "name": "…", "subject": "…", "templateId": "uuid",
  "templateName": "…", "listIds": ["uuid"], "lists": [ { "id", "name" } ],
  "senderName": "…", "senderEmail": "…", "replyTo": "…" | null,
  "status": "draft", "scheduledAt": null, "startedAt": null, "completedAt": null,
  "pausedAt": null, "cancelReason": null, "errorMessage": null,
  "totalRecipients": 0, "sentCount": 0, "failedCount": 0, "skippedCount": 0,
  "progress": { "processed": 0, "total": 0, "percent": 0 },
  "createdAt": "…", "updatedAt": "…" }
```

Statuses: `draft | scheduled | queued | processing | paused | completed | failed | cancelled`.

### Endpoints (all authenticated; mutating ones need CSRF)

| Method   | Path                                             | Notes                                         |
| -------- | ------------------------------------------------ | --------------------------------------------- |
| `GET`    | `/api/campaigns?status=&search=&page=&pageSize=` | list                                          |
| `POST`   | `/api/campaigns`                                 | create draft                                  |
| `GET`    | `/api/campaigns/:id`                             | detail + progress                             |
| `PATCH`  | `/api/campaigns/:id`                             | edit while `draft`/`scheduled`                |
| `DELETE` | `/api/campaigns/:id`                             | only `draft`/`cancelled`/`failed`             |
| `POST`   | `/api/campaigns/:id/preview`                     | `{ "sampleEmail": "…" }` → rendered html/text |
| `POST`   | `/api/campaigns/:id/test`                        | `{ "to": "you@example.com" }` → test send     |
| `POST`   | `/api/campaigns/:id/schedule`                    | `{ "scheduledAt": "ISO" }` (must be future)   |
| `POST`   | `/api/campaigns/:id/activate`                    | `draft                                        | scheduled`→`queued`  |
| `POST`   | `/api/campaigns/:id/pause`                       | `queued                                       | processing`→`paused` |
| `POST`   | `/api/campaigns/:id/resume`                      | `paused` → `queued`                           |
| `POST`   | `/api/campaigns/:id/cancel`                      | `{ "reason": "…" }`                           |
| `GET`    | `/api/campaigns/:id/recipients?status=&page=`    | per-recipient results                         |

`POST /api/campaigns` body:

```jsonc
{
  "name": "December promo",
  "subject": "Hi {{first_name}}",
  "templateId": "uuid",
  "listIds": ["uuid"],
  "senderName": "Acme",
  "senderEmail": "news@acme.example",
  "replyTo": "support@acme.example",
  "idempotencyKey": "client-generated-optional-uuid",
}
```

Validation before activation:

- at least one list, template exists and validates, sender identity configured,
- at least one eligible recipient after suppression filtering,
- a global **emergency stop** (`system_settings.emergency_stop`) blocks activation
  with `409 { code: "conflict", details: { "emergencyStop": true } }`.

Duplicate activation → `409 { code: "conflict" }` (idempotency guard).

---

## 8. Providers

`ProviderObject`:

```jsonc
{
  "id": "uuid",
  "slug": "brevo",
  "name": "Brevo",
  "enabled": true,
  "priority": 10,
  "config": { "fromEmail": "news@acme.example", "fromName": "Acme" },
  "secretRef": "BREVO_API_KEY",
  "hasCredential": true,
  "dailyLimit": 300,
  "monthlyLimit": 9000,
  "rateLimitPerMinute": 30,
  "healthStatus": "healthy",
  "lastHealthAt": "…",
  "lastHealthDetail": "…",
  "sentToday": 42,
  "sentThisMonth": 900,
  "remainingToday": 258,
}
```

- `GET /api/providers`
- `PATCH /api/providers/:id` `{ enabled?, priority?, dailyLimit?, monthlyLimit?,
rateLimitPerMinute?, config? }`
- `POST /api/providers/:id/health` → performs a credential/capability check →
  `{ "ok": true, "data": { "healthStatus": "healthy", "detail": "…" } }`
- `GET /api/providers/capacity` →

```jsonc
{
  "ok": true,
  "data": {
    "targetDailyLimit": 3000,
    "maxDailyLimit": 6000,
    "usedToday": 420,
    "remainingToday": 2580,
    "verifiedCapacity": 1500,
    "shortfall": 1500,
    "budgetUsd": 0,
    "estimatedMonthlyCostUsd": 0,
    "providers": [
      {
        "slug": "brevo",
        "enabled": true,
        "verifiedDailyCapacity": 300,
        "remainingToday": 258,
        "estimatedMonthlyCostUsd": 0,
      },
    ],
    "notes": [
      "Verified capacity is the sum of configured local safety limits for enabled providers.",
    ],
  },
}
```

`verifiedCapacity` is **never** larger than the sum of configured/verified
limits — the API reports a shortfall instead of promising volume.

---

## 9. Settings

- `GET /api/settings` →
  `{ "ok": true, "data": { "settings": { "targetDailyLimit": 3000, "maxDailyLimit": 6000,
 "emergencyStop": false, "globalPause": false, "defaultSenderName": "",
 "defaultSenderEmail": "", "replyTo": "", "sendingWindowStart": "08:00",
 "sendingWindowEnd": "20:00", "timezone": "UTC",
 "monthlyBudgetUsd": 0, "costAlertThresholdUsd": 0 } } }`
- `PATCH /api/settings` — same shape, partial. Changing limits above
  `maxDailyLimit` requires `confirm: true`.

- `POST /api/settings/emergency-stop` `{ "enabled": true, "reason": "…" }`
- `POST /api/settings/global-pause` `{ "paused": true, "reason": "…" }`

---

## 10. Audit

- `GET /api/audit?action=&page=&pageSize=`

```jsonc
{ "ok": true, "data": { "items": [ { "id": "uuid", "actorUserId": "uuid" | null,
    "actorType": "user", "action": "contact.imported", "targetType": "list",
    "targetId": "uuid", "metadata": {}, "ipAddress": null, "createdAt": "…" } ],
    "total": 0, "page": 1, "pageSize": 25 } }
```

---

## 11. Cron endpoints (cron-job.org)

All four accept **only** `POST` with header
`Authorization: Bearer <CRON_SECRET>`. No cookie/CSRF required.

Common failure responses:

| Status | Meaning                                               |
| ------ | ----------------------------------------------------- |
| `401`  | missing/mismatched bearer token                       |
| `429`  | rate limited (max 30 invocations / minute / endpoint) |

A duplicate run for the same idempotency bucket answers **`200`** with
`{ "ok": true, "data": { "runKey": "…", "duplicate": true } }` (no
`durationMs`). Retries and double-fired schedules are expected traffic, not
errors; the duplicate is counted on the original `cron_executions` row
(`duplicate_count`).

Successful (non-duplicate) runs return
`{ "ok": true, "data": { "runKey": "…", "durationMs": 12, "…": "endpoint specific" } }`.

### `POST /api/cron/dispatch`

Promotes due `scheduled` campaigns to `queued` and enqueues their recipients.

```jsonc
{
  "ok": true,
  "data": {
    "runKey": "dispatch:2026-12-08T10:01",
    "activatedCampaigns": 1,
    "enqueuedRecipients": 120,
    "deferred": 0,
  },
}
```

### `POST /api/cron/process`

Claims up to `PROCESS_BATCH_SIZE` ready recipients, renders, sends through the
selected provider, records usage and delivery logs.

```jsonc
{ "ok": true, "data": { "runKey": "process:…", "claimed": 25, "sent": 23,
  "failed": 1, "deferred": 1, "skipped": 0,
  "stoppedReason": null | "global_pause" | "emergency_stop" | "quota_reached" } }
```

### `POST /api/cron/reconcile`

Processes stored webhook events, reconciles delivery logs, refreshes provider
health, recomputes campaign statistics.

```jsonc
{
  "ok": true,
  "data": {
    "runKey": "reconcile:…",
    "webhooksProcessed": 4,
    "campaignsUpdated": 1,
    "providersChecked": 2,
  },
}
```

### `POST /api/cron/cleanup`

Purges expired sessions, old `cron_executions` rows (> 14 days), processed
webhook events (> 7 days), delivery logs older than the retention setting.

```jsonc
{
  "ok": true,
  "data": {
    "runKey": "cleanup:…",
    "sessions": 3,
    "cronExecutions": 12,
    "webhookEvents": 40,
    "deliveryLogs": 0,
  },
}
```

### `GET /api/health`

Public, no auth. `{ "ok": true, "status": "healthy", "service": "cloudmail-automator", "time": "…" }`

---

## 12. Webhooks (provider → Cloudflare)

| Path                         | Provider | Signature                                                           |
| ---------------------------- | -------- | ------------------------------------------------------------------- |
| `POST /api/webhooks/brevo`   | Brevo    | `X-Signature` = HMAC-SHA256 of raw body with `BREVO_WEBHOOK_SECRET` |
| `POST /api/webhooks/mailjet` | Mailjet  | `mj-signature` = SHA256(hex) of `timestamp.secret`                  |

- Invalid/missing signature → `401`.
- Replayed `event_key` → `200 { "duplicate": true }` (idempotent).
- Always `200` for valid-but-ignored events so providers stop retrying.

---

## 13. Public unsubscribe

### `GET /u/:token`

Renders a small HTML page (no auth). Token = HMAC-signed payload
`<contactId>.<expiresAt>`.

### `POST /api/unsubscribe`

Public, rate limited. Body `{ "token": "…", "reason": "…" }` →
`{ "ok": true, "data": { "unsubscribed": true, "email": "…" } }`

Also accepts `List-Unsubscribe-Post: List-Unsubscribe=One-Click` style bodies
(`List-Unsubscribe=One-Click`) for RFC 8058 one-click unsubscribe.

Effects (idempotent): `contacts.status = 'unsubscribed'`, suppression row with
reason `unsubscribe`, `consent_records` row, campaign recipient rows marked
`skipped`.

---

## 14. Assets (R2)

- `POST /api/assets` (auth + CSRF) — `Content-Type: application/json`,
  `{ "key": "templates/logo.png", "contentBase64": "…", "contentType": "image/png" }`
  → `{ "ok": true, "data": { "key": "…", "url": "/api/assets/…" } }`
- `GET /api/assets/:key` — public read for images referenced by templates.
- `DELETE /api/assets/:key` (auth + CSRF)

Max upload: 2 MB.
