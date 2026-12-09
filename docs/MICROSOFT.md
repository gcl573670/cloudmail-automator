# Microsoft 365 provider

Microsoft 365 is an **optional** provider in CloudMail Automator. It is the one
provider where _configured_ does not mean _allowed to send_: the account type,
the granted permissions, the sender identity and Microsoft's own anti-spam
decisions all decide whether a message is accepted — and published daily limits
say nothing about whether bulk sending is permitted at all.

Because of that, this provider carries rules the other five do not:

1. **Purpose gating** — marketing campaigns never route through Microsoft 365.
2. **Pre-activation verification** — a checklist must pass before it can be
   enabled, and it is re-checked when the identity changes.
3. **Aggregate ceiling + holds** — Microsoft accounts are never rotated to
   continue past a limit or an enforcement hold.
4. **Reference limits are not capacity** — documented figures are shown for
   context and never counted as available sending volume.

---

## 1. Appropriate use

Use Microsoft 365 only for **authorized correspondence and business
notifications**: receipts, account notices, appointment reminders, support
replies and other messages the recipient expects from your organization.

Route **marketing newsletters and promotional bulk email through a provider
that explicitly supports bulk marketing email** (Brevo, Resend, Mailjet,
SMTP2GO, SES). This is enforced in code, not just by convention:

- Every campaign stores a `purpose` (`marketing` | `transactional`), defaulting
  to the conservative `marketing`.
- The dispatcher only considers a provider when
  `provider.capabilities.supportsBulkMarketing || purpose === 'transactional'`.
- The Microsoft adapter declares `supportsBulkMarketing: false`; the other five
  adapters declare `true`.

So a `marketing` campaign can never reach Microsoft 365 — even if Microsoft is
the only enabled provider, the send is refused honestly with
`no_provider_capacity` instead of being forced through a provider that forbids
it.

Never assume the published 10,000-recipient daily figure means unrestricted
bulk marketing is permitted. Microsoft's acceptable-use policy, the tenant's
anti-spam policies and the mailbox's reputation decide what is actually
accepted.

---

## 2. Account types — not interchangeable

The three Microsoft account families have **different limits and different
products**. They must be declared explicitly (`config.accountType`) and the
verification cross-checks the declaration against what Microsoft reports.

| `accountType`      | What it is                                     | Documented daily recipients | Per message | Per minute | Extra caps                                            |
| ------------------ | ---------------------------------------------- | --------------------------- | ----------- | ---------- | ----------------------------------------------------- |
| `outlook_personal` | Free Outlook.com / Hotmail / Live consumer     | **not published** (`null`)  | —           | —          | Temporary lower quota for new accounts                |
| `m365_personal`    | Outlook.com with Microsoft 365 Personal/Family | 5,000                       | 500         | —          | 1,000/day to _non-relationship_ recipients            |
| `m365_business`    | Work/school account on Exchange Online         | 10,000 (rolling 24h)        | 500         | 30         | Tenant-wide external cap (TERRL), 500/msg (max 1,000) |

Sources are recorded with the constants in
[`src/microsoft/accountTypes.ts`](../src/microsoft/accountTypes.ts)
(Exchange Online limits, Outlook.com sending limits, Graph throttling — checked
2026-12).

### Reference limits are configuration, not capacity

- The figures above are **configurable reference limits**. They appear in
  `GET /api/providers/capacity` as `providers[].referenceLimits` and in the
  dashboard as context.
- They are **never** added to `verifiedCapacity`. Only a local `dailyLimit` on
  the provider row makes Microsoft count towards capacity — exactly like every
  other provider (unknown capacity is zero capacity).
- Operators can override any figure per provider through
  `config.referenceLimits` when Microsoft updates its documentation; the
  override only changes what is displayed.

---

## 3. Transports

| `config.transport` | Mechanism                                                       | Credentials                                                   | Hosts                                                                         |
| ------------------ | --------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `graph` (default)  | Microsoft Graph `POST /me/sendMail` (or `/users/{id}/sendMail`) | OAuth 2.0 via Entra app (`MS_CLIENT_ID` / `MS_CLIENT_SECRET`) | `graph.microsoft.com`, `login.microsoftonline.com`                            |
| `smtp`             | Exchange Online SMTP AUTH over STARTTLS                         | Mailbox credentials (`MS_SMTP_USERNAME` / `MS_SMTP_PASSWORD`) | `smtp.office365.com` (business), `smtp-mail.outlook.com` (personal), port 587 |

Notes:

- SMTP AUTH must be **enabled for the mailbox** (admin center → _Mail flow_ →
  _SMTP relay_ / client submission). Where an organization has disabled it, the
  SMTP transport is simply unavailable — the verification reports that as a
  failure rather than pretending.
- The SMTP transport opens a real socket through `cloudflare:sockets`
  (`secureTransport: 'starttls'`), authenticates with `AUTH LOGIN`, dot-stuffs
  the DATA payload (RFC 5321 §4.5.2) and classifies Microsoft's reply codes
  (`554 5.2.0 SubmissionQuotaExceeded`, `550 5.7.1` policy, `535 5.7.3` auth,
  `432 4.3.2` concurrency).
- The Graph transport retries **once** on `401` with a forced token refresh,
  then re-sends with the new bearer token.

### Authentication modes (Graph only)

| `config.authMode`     | Flow                               | Requirement                                                                                          |
| --------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `delegated` (default) | Authorization code + refresh token | An Entra app with a redirect URI; the admin signs in with **their** mailbox                          |
| `app`                 | Client credentials                 | **Business/Exchange Online tenants only**, application permission `Mail.Send` **with admin consent** |

`app` + a personal account type is rejected at validation time
(`422`) — client credentials cannot authenticate against consumer Microsoft
accounts.

---

## 4. Setup

### 4.1 Register the app (Entra ID)

1. **Entra ID → App registrations → New registration**
   - Supported account type: _Accounts in this organizational directory only_
     for Exchange Online, or _Personal Microsoft accounts_ for Outlook.com, or
     _Accounts in any organizational directory and personal Microsoft accounts_
     if you need both.
2. Add a redirect URI of type **Web**:
   `https://<your-worker>/api/providers/microsoft/callback`
   (for local development: `http://localhost:8787/api/providers/microsoft/callback`).
3. **Certificates & secrets → New client secret** — copy the value.
4. **API permissions**:
   - delegated: `Mail.Send`, `User.Read`, `offline_access` (delegated)
   - app-only: add application permission `Mail.Send` and grant **admin consent**

### 4.2 Store the secrets

```sh
npx wrangler secret put MS_CLIENT_ID
npx wrangler secret put MS_CLIENT_SECRET
npx wrangler secret put MS_SMTP_USERNAME   # SMTP transport only
npx wrangler secret put MS_SMTP_PASSWORD   # SMTP transport only
```

No secret is ever accepted through the dashboard or stored in git: the API
exposes only `secretRef` and `hasCredential`.

### 4.3 Configure the provider row

`PATCH /api/providers/<microsoft-id>` (or the **Providers** page):

```json
{
  "config": {
    "transport": "graph",
    "authMode": "delegated",
    "accountType": "m365_business",
    "mailbox": "ops@contoso.onmicrosoft.com",
    "fromAddress": "ops@contoso.onmicrosoft.com",
    "tenantId": "organizations"
  },
  "dailyLimit": 300,
  "rateLimitPerMinute": 30
}
```

- `accountType` is required — the API refuses a Microsoft config without it
  (`422`), because the three types must never be treated as interchangeable.
- `mailbox` is required for Graph; `fromAddress` is required for SMTP.
- `dailyLimit` is **your** safety limit. Keep it at or below the documented
  figure for the account type, and below what the mailbox's reputation can
  actually sustain.

---

## 5. Connecting the account (OAuth 2.0)

```
POST /api/providers/<id>/microsoft/connect   → { authorizeUrl, redirectUri, expiresInSeconds }
   ↓ browser redirect
GET  /login.microsoftonline.com/…/authorize  (scope: offline_access Mail.Send User.Read)
   ↓ redirect back
GET  /api/providers/microsoft/callback?code=…&state=…
   ↓ 302
#/providers?microsoft=connected              (dashboard shows the result)
```

- `state` is a single-use 64-hex value bound to the administrator who started
  the flow, with a 10-minute TTL (`oauth_states`). It is consumed **exactly
  once**, before the code is exchanged — that single-use check _is_ the CSRF
  protection, which is why the callback route is registered before the session
  middleware (Microsoft redirects the browser top-level, without a session).
- The callback route is `GET /api/providers/microsoft/callback`; every other
  route in that router still requires an authenticated session.
- Expired/unused states are swept by the `cleanup` cron
  (`purgeExpiredOAuthStates`).

### Token storage and refresh

- Access + refresh tokens are stored in `provider_oauth_tokens`, **encrypted
  at rest** with AES-256-GCM under a key derived from `SESSION_SECRET`
  (payload `v1.<iv>.<ciphertext>` — see `src/microsoft/crypto.ts`).
- `getMicrosoftAccessToken()` returns a still-valid access token without any
  network call; within the expiry margin it refreshes proactively; on `401` the
  adapter forces one refresh and retries the send once.
- Microsoft's rotated refresh token always wins over the stored one.
- `invalid_grant` (revoked/expired consent) is classified as
  `reconnect_required` — the dashboard asks you to reconnect instead of
  retrying forever.
- **Disconnect** (`POST /api/providers/<id>/microsoft/disconnect`) deletes the
  tokens, removes the stored verification and clears `verified_at`.

---

## 6. Pre-activation verification

`POST /api/providers/<id>/verify` runs the checklist and stores the result in
`config.microsoftVerification`, setting `providers.verified_at` **only when it
passes**.

| Check                | What it proves                                                                   | Possible outcomes          |
| -------------------- | -------------------------------------------------------------------------------- | -------------------------- |
| `configuration`      | transport, account type and address are all set                                  | `pass` / `fail`            |
| `authentication`     | Graph token acquisition, or a real SMTP AUTH handshake                           | `pass` / `fail`            |
| `account_type`       | declared type matches what Microsoft reports (`/me`, licences, domain)           | `pass` / `fail` / `manual` |
| `sending_permission` | token scope contains `Mail.Send` (delegated) / admin consent status (app-only)   | `pass` / `fail` / `manual` |
| `sender_identity`    | `fromAddress` matches the mailbox (same address or same domain)                  | `pass` / `fail`            |
| `restrictions`       | no active enforcement hold; outbound-spam / anti-spam state confirmed by a human | `manual` / `fail`          |
| `reference_limits`   | reference figures loaded for the declared account type                           | `pass`                     |

A check that cannot be answered programmatically (admin consent status, the
admin center's restriction state) is reported as **`manual`** with instructions
— it is never silently treated as a pass. `manual` does not block enabling;
`fail` does.

**The enable gate:** `PATCH /api/providers/:id { "enabled": true }` returns
`409` with `details.code = "requiresVerification"` unless a passing
verification exists and is younger than **30 days**
(`VERIFICATION_MAX_AGE_MS`).

**Changing the identity voids the pass.** Editing `transport`, `authMode`,
`accountType`, `mailbox` or `fromAddress` clears the stored verification and
`verified_at`, so the next enable attempt requires a fresh run. Disconnecting
does the same.

The checklist is also what makes the _current_ restriction state part of the
decision: an active `policy_blocked` / `quota_exceeded` hold fails
`restrictions` with an explicit instruction **not to rotate accounts to work
around it**.

---

## 7. Throttling, errors and holds

### Graph classification (`src/email/adapters/microsoft.ts`)

| Signal                                                          | Classified as        | Permanent | Behaviour                                      |
| --------------------------------------------------------------- | -------------------- | --------- | ---------------------------------------------- |
| `401` after a forced refresh                                    | `auth_failed`        | yes       | health → `unhealthy`, reconnect required       |
| quota text/code (e.g. `QuotaExceeded`, often returned as `403`) | `quota_exceeded`     | no        | 15-minute retry delay **and** a provider hold  |
| `403` without quota                                             | `auth_failed`        | yes       | missing `Mail.Send` / consent                  |
| `429` + `Retry-After`                                           | `rate_limited`       | no        | honours `Retry-After`, opens a throttle window |
| `400` + recipient text                                          | `invalid_recipients` | yes       | recipient marked failed                        |

> The quota test runs **before** the `403` branch on purpose: Microsoft reports
> sending-quota problems as `403 QuotaExceeded`, which is a temporary capacity
> condition, not a missing permission.

### SMTP classification (`src/microsoft/smtp.ts`)

`554 5.2.0 SubmissionQuotaExceeded` → `quota_exceeded` (temporary) ·
`550 5.7.1 … policy` → `policy_blocked` (temporary hold) ·
`535 5.7.3` → `auth_failed` (permanent) · `432 4.3.2` / `450` → `rate_limited`.

### Throttle windows and enforcement holds

- Every Microsoft failure writes `providers.throttle_until` /
  `throttle_reason` (`rate_limited`, `quota_exceeded`, `policy_blocked`).
- The capacity report shows them, and the dispatcher skips the row while the
  window is active.
- **`policy_blocked` and `quota_exceeded` are enforcement holds that apply to
  _all_ Microsoft rows**, not just the one that failed — an account that has
  been stopped by Microsoft is treated as a signal about the whole Microsoft
  integration, not as an invitation to send from a different account.
- A plain `rate_limited` window remains per-row.

### No account rotation

There is deliberately **no** multi-account fan-out for Microsoft:

- The aggregate ceiling is `min(dailyLimit of enabled Microsoft rows)` — adding
  accounts cannot raise it.
- `GET /api/providers/capacity` reports `microsoftAggregate`
  (`providerCount`, `configuredCeiling`, `sentToday`, `remaining`,
  `holdActive`, `holdUntil`, `holdReason`) plus an explicit note that Microsoft
  accounts are never rotated past a limit or hold.
- Campaigns, cron jobs and the dispatcher contain no code path that picks a
  second Microsoft account to continue a blocked send.

Rotating Microsoft accounts to evade quotas or sending enforcement is not
supported and will not be added.

---

## 8. Daily recipient tracking

- Every accepted send writes `provider_usage` for the Microsoft row and a
  `delivery_logs` entry, so **sent today** is measured from real accepted
  sends — never estimates.
- `sentTodayForProviders()` feeds `microsoftAggregate.sentToday`.
- Reference limits (10,000 / 5,000 / unpublished) never appear in
  `verifiedCapacity`; the capacity notes say so explicitly:
  _“the documented 10,000 recipients/day … is a reference limit, not available
  capacity — set a local daily limit to count it.”_
- The queue simply waits when capacity is exhausted (`no_provider_capacity` /
  `daily_limit_reached`) instead of pushing volume anywhere.

---

## 9. API summary

| Method & path                                  | Purpose                                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET  /api/providers`                          | includes the Microsoft row (`config`, `verifiedAt`, `throttleUntil`, `throttleReason`) |
| `GET  /api/providers/capacity`                 | per-provider `referenceLimits` + `microsoftAggregate`                                  |
| `PATCH /api/providers/:id`                     | config + limits; **enable requires a fresh verification** (409 `requiresVerification`) |
| `POST /api/providers/:id/verify`               | run the pre-activation checklist                                                       |
| `POST /api/providers/:id/microsoft/connect`    | start the OAuth flow → `authorizeUrl`                                                  |
| `GET  /api/providers/microsoft/callback`       | OAuth redirect target (public by design; state is the proof)                           |
| `POST /api/providers/:id/microsoft/disconnect` | delete tokens, void verification                                                       |
| `POST /api/providers/:id/health`               | Graph token + `/me`, or SMTP AUTH handshake                                            |

Audit actions written: `provider.microsoft_connect_started`,
`provider.microsoft_connected`, `provider.microsoft_disconnected`,
`provider.verified`.

Client-supplied config can never include `microsoftVerification` or `oauth` —
those are server-managed, so a client cannot write its own passing verification.

---

## 10. Before you enable it — checklist

- [ ] Account type declared correctly (free Outlook.com, M365 Personal, or
      Business/Exchange Online) and confirmed by the verification.
- [ ] Authentication works (delegated sign-in completed, or SMTP AUTH enabled
      for the mailbox).
- [ ] `Mail.Send` granted (delegated scope, or app permission with admin
      consent for app-only).
- [ ] Sender identity (`fromAddress`) matches the mailbox.
- [ ] No outbound-spam restriction, transport rule or anti-spam policy blocks
      the mailbox — confirmed in the Microsoft 365 admin center.
- [ ] The account complies with Microsoft's acceptable-use policy, and the
      messages you plan to send are correspondence/notifications the recipient
      expects.
- [ ] A **local `dailyLimit`** is set at or below the documented figure for
      this account type.
- [ ] Marketing campaigns are marked `purpose = marketing` (the default) so
      they can never route through this provider.

---

## 11. Tests

`tests/workers/microsoft.test.ts` (30 tests) runs entirely against **mocked**
Graph responses, a scripted fake SMTP session and local crypto — no test ever
contacts Microsoft or performs a real send. It covers account-type distinctness,
reference-limit semantics, purpose routing (including “marketing never reaches
Microsoft”), 401-refresh-retry, Graph/SMTP error classification, enforcement
holds and the no-rotation ceiling, OAuth state single-use, encrypted token
storage and refresh, the enable gate and identity-change invalidation, and a
full transactional campaign through the queue.
