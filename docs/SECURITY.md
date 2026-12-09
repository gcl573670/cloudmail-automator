# Security

Threat model and countermeasures for CloudMail Automator. Everything below is
implemented in code and covered by the test suite (`tests/workers/auth.test.ts`,
`tests/workers/webhooks.test.ts`, `tests/workers/unsubscribe.test.ts`,
`tests/workers/microsoft.test.ts`).

---

## 1. Authentication

- **Password hashing** — PBKDF2-HMAC-SHA256, 100,000 iterations, 16-byte
  random salt, via the platform WebCrypto API (no dependency, native in
  workerd). Stored format: `pbkdf2-sha256$iterations$salt$hash`.
  100k iterations ≈ 3 ms on the Workers runtime and is the **maximum the
  runtime accepts** — `crypto.subtle.deriveBits` throws
  `NotSupportedError: iteration counts above 100000 are not supported`
  (observed in production; this cap also keeps hashing inside the free
  plan's 10 ms CPU/request budget). See the trade-off discussion below.
- **Login hardening** — identical response for unknown user vs. wrong
  password (`Invalid email or password.`), per-IP limit 20/15 min, per-email
  limit 5/15 min, `failed_logins` counter with `locked_until` lockout.
- **First-run setup** — `POST /api/setup` is gated by `SETUP_ADMIN_TOKEN`
  and answers `409` forever after the first administrator exists.

## 2. Sessions & CSRF

- Session ids are 32 random bytes; only the **SHA-256 digest** is stored in
  `sessions`, so a database leak cannot be replayed as a live session.
- Cookie: `cm_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, with expiry
  (`purgeExpiredSessions` runs in the cleanup cron).
- CSRF: every non-GET request must carry `x-csrf-token` matching the token
  issued at login/setup (also `SameSite=Lax` double-submit), verified in
  constant time. Missing or wrong token → `403`.
- `requireAuth()` performs session lookup **and** CSRF verification in one
  place, so no authenticated router can forget it.

## 3. Rate limiting

D1-backed fixed-window limiter (`src/security/rateLimit.ts`). KV was
rejected deliberately: KV writes are eventually consistent (up to 60 s),
which makes rate limiting leaky and untestable; D1 is strongly consistent,
free-plan friendly and colocated with the data.

| Key                           | Limit       |
| ----------------------------- | ----------- |
| Login per IP                  | 20 / 15 min |
| Login per email               | 5 / 15 min  |
| Setup                         | 10 / hour   |
| Generic API writes (per IP)   | 60 / min    |
| Cron endpoints (per endpoint) | 30 / min    |
| Webhooks (per provider + IP)  | 120 / min   |
| Public unsubscribe (per IP)   | 30 / 15 min |

Endpoints with their own limiter are excluded from the generic write limiter
so their budgets stay independent.

## 4. Secrets

- No secrets in git: `.gitignore` covers `.env`, `.dev.vars`, `dist/`;
  `.env.example` contains placeholders only.
- Runtime secrets are Cloudflare Worker secrets (`wrangler secret put`);
  the dashboard exposes only `secretRef` + `hasCredential`, never a value.
- GitHub Actions receives secrets from the repository secret store and only
  pushes values that are present — the workflow output never echoes them.
- Microsoft 365 uses `MS_CLIENT_ID` / `MS_CLIENT_SECRET` (Entra app) and
  `MS_SMTP_USERNAME` / `MS_SMTP_PASSWORD` (SMTP AUTH transport), all Worker
  secrets. The client secret and the mailbox password are never returned by
  any endpoint, never logged and never stored in `providers.config`.

## 5. Microsoft 365 OAuth (delegated connections)

- **Tokens are encrypted at rest.** Access and refresh tokens live in
  `provider_oauth_tokens` as AES-256-GCM payloads (`v1.<iv>.<ciphertext>`)
  under a key derived from `SESSION_SECRET` (`src/microsoft/crypto.ts`). A
  database dump alone cannot be replayed against Microsoft Graph.
- **Single-use `state` is the CSRF proof.** The callback route
  (`GET /api/providers/microsoft/callback`) is registered _before_ the session
  middleware because Microsoft performs a top-level browser redirect with no
  cookie. The `state` value is a 64-hex random token bound to the
  administrator who started the flow, stored in `oauth_states` with a
  10-minute TTL, and consumed **exactly once** before the authorization code
  is exchanged — a replayed, forged or expired state fails before any network
  call. Every other route in the provider router still requires a session.
- **States are swept** by the cleanup cron (`purgeExpiredOAuthStates`), so a
  dangling state cannot be replayed later.
- **No token in URLs or responses.** The connect endpoint returns only
  `authorizeUrl`, `redirectUri` and `expiresInSeconds`; tokens are written
  server-side by the callback and exposed only as `oauth.account` /
  `oauth.connectedAt` metadata.
- **Minimal scopes**: `offline_access Mail.Send User.Read` — nothing broader
  is requested.
- **Disconnect deletes the tokens** and voids the stored verification, so a
  revoked connection cannot keep sending.
- **Client-supplied config cannot forge verification.** `PATCH
/api/providers/:id` silently drops `microsoftVerification` and `oauth`; only
  the server-side verification run can write them.
- **Failures are honest**: a revoked/refresh-expired grant becomes
  `reconnect_required` (no infinite retry loop), and Graph `401` after a
  forced refresh is a permanent `auth_failed`.

## 6. Webhook verification (fail-closed)

- **Brevo** — `X-Signature` must equal HMAC-SHA256 of the raw body with
  `BREVO_WEBHOOK_SECRET` (hex _or_ base64url encoding of the same keyed
  digest accepted).
- **Mailjet** — `mj-signature` must equal SHA-256 of `timestamp.secret` with
  `MAILJET_WEBHOOK_SECRET`, and the presented timestamp must be the one that
  was signed.
- Missing secret, missing signature or mismatch → `401`. An unverified event
  is **never** applied.
- Signatures are compared with a constant-time helper.
- Stored events are idempotent on `(provider, event_key)`: provider retries
  are harmless, and events are applied later by the reconcile cron so a slow
  provider can never block the webhook response.

## 7. Unsubscribe tokens

- Signed (`SESSION_SECRET`) payload `contactId.expiry`, 30-day TTL,
  verified in constant time.
- One-click unsubscribe per RFC 8058: JSON API and
  `application/x-www-form-urlencoded` (`List-Unsubscribe=One-Click`) body.
- The public landing page (`GET /u/:token`) is served with
  `noindex, nofollow` and never executes untrusted content.

## 8. Compliance invariants (enforced in code, tested)

1. An import without documented consent creates **`pending`** contacts —
   pending contacts are never emailed.
2. A suppressed address cannot be added, imported, re-subscribed or resumed;
   suppression outranks consent and admin overrides.
3. `unsubscribe` and `complaint` suppressions can only be cleared through an
   explicit, audited decision path — and the API refuses them outright
   (`409`); soft reasons (`manual`, `hard_bounce` removal) are audited.
4. Deleting a contact keeps its suppression row, so re-import stays blocked.
5. Consent trail (`consent_records`) and audit log (`audit_logs`) are
   append-only; no API surface edits or deletes them.

## 9. Input handling & output safety

- All request bodies are validated with zod before touching the database.
- Template HTML is sanitised on write (scripts, event handlers and
  dangerous URLs stripped) and re-sanitised on render.
- CSV import caps: 5 MB per request, 2,000-row chunks, column mapping
  validated; export is authenticated and audited.
- Webhook payloads ≤ 1 MB.
- Asset keys are normalised; `..`, `\` and NUL are rejected (no bucket
  traversal). Uploads ≤ 2 MB.
- Error envelopes never leak stack traces; provider errors are normalised
  to machine codes.

## 10. Audit logging

Every sensitive action writes `audit_logs`: sign-ins, setup, contact/list/
template/campaign CRUD, imports, exports, suppressions, activation, pause/
resume/cancel, test sends, settings changes, emergency stop, provider edits,
asset uploads, cron runs. Entries carry actor, target, metadata and client IP,
and are visible at `GET /api/audit`. Failures to write an audit entry never
break the operation (logged, not thrown).

## 11. Known trade-offs

- **PBKDF2 iteration count vs. CPU budget.** On the free plan a request gets
  10 ms of CPU, and the runtime independently hard-caps PBKDF2 at 100,000
  iterations — above that `deriveBits` throws `NotSupportedError`. The default
  is therefore exactly 100k (~3 ms), the strongest work factor the platform
  allows on any plan. Raising it further would require a different KDF (e.g.
  Argon2 via WebAssembly). The stored format carries the iteration count, so
  parameters can change without invalidating existing credentials — but note a
  hash created _above_ the runtime cap cannot be verified on this runtime at
  all (verification fails closed). No such hashes exist here: the cap was
  found during first-run setup, before any user was created.
- **Rate limiting is per-IP.** Behind shared NATs legitimate users share a
  budget; limits are set generously for humans and fatal for scripts.
- **No 2FA.** Single-administrator deployments are supported by strong
  password policy, lockout and audit; TOTP would be the next addition.

## 12. Reporting

Report security issues privately to the repository owner; do not open a
public issue for exploitable vulnerabilities.
