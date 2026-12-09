# Cron setup (cron-job.org)

The platform has no internal scheduler: four HTTP endpoints are called
externally by [cron-job.org](https://cron-job.org) (or any scheduler that can
send a Bearer token).

## Endpoints

| Endpoint                   | Suggested schedule | Purpose                                                                                                    |
| -------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `POST /api/cron/dispatch`  | every 5 minutes    | Promotes due `scheduled` campaigns to `queued` and materialises their recipient queue                      |
| `POST /api/cron/process`   | every 1 minute     | Claims a batch of queued recipients and sends them (the actual delivery loop)                              |
| `POST /api/cron/reconcile` | every 5 minutes    | Applies stored webhook events, checks provider health, reclaims stuck leases, finalises finished campaigns |
| `POST /api/cron/cleanup`   | daily (e.g. 03:15) | Purges expired sessions, rate-limit windows, old cron executions and delivery logs past retention          |

`GET /api/health` is unauthenticated and returns
`{ ok: true, service: "cloudmail-automator" }` — use it for uptime checks.

## Authentication

Every cron request must send:

```
Authorization: Bearer <CRON_SECRET>
```

`CRON_SECRET` is a Cloudflare Worker secret (`npx wrangler secret put
CRON_SECRET`). Missing, wrong, or non-Bearer credentials → `401`.

## Idempotency & duplicates

Each run is keyed by `endpoint + schedule bucket`
(`runKey = "<endpoint>:<ISO bucket>"`, bucket = 1 minute for dispatch/process,
1 hour for reconcile/cleanup). The first call in a bucket executes the job;
any further call in the same bucket answers:

```json
{ "ok": true, "data": { "runKey": "dispatch:2026-12-09T…Z", "duplicate": true } }
```

**HTTP 200, not an error** — retries and double-fired schedules are expected
traffic. The duplicate is counted on the original `cron_executions` row
(`duplicate_count`) so the outcome of the run that actually happened is never
overwritten.

Each endpoint is additionally rate limited to 30 invocations/minute.

## cron-job.org configuration

1. Create an account at cron-job.org → **Create cronjob**.
2. **URL**: `https://<your-worker>.workers.dev/api/cron/dispatch`
3. **Method**: `POST`
4. **Schedule**: every 5 minutes (repeat for the other three endpoints with
   the schedules above).
5. **Headers**: `Authorization: Bearer <CRON_SECRET>` (under _Advanced
   settings → Request headers_).
6. Enable **Save response** for the first few days so you can see the job
   results (`activatedCampaigns`, `sent`, `stoppedReason`, …) in the
   cron-job.org history.
7. Set an alert email so a failing endpoint notifies you.

Repeat steps 2–6 for `/process`, `/reconcile` and `/cleanup`.

## Reading the results

Success response shape:

```jsonc
{
  "ok": true,
  "data": {
    "runKey": "process:2026-12-09T12:34:00.000Z",
    "durationMs": 412,
    "claimed": 25,
    "sent": 24,
    "failed": 0,
    "deferred": 1,
    "skipped": 0,
    "stoppedReason": null,
  },
}
```

Useful `stoppedReason` values from `/process`:

| Value                    | Meaning                                       | Action                                   |
| ------------------------ | --------------------------------------------- | ---------------------------------------- |
| `emergency_stop`         | Emergency stop is ON in Settings              | turn it off when the incident is over    |
| `global_pause`           | Global pause is ON                            | lift the pause to resume                 |
| `daily_limit_reached`    | verified capacity for today is used           | none — resumes after the daily reset     |
| `outside_sending_window` | current time is outside the configured window | none — resumes inside the window         |
| `no_provider_available`  | no enabled/healthy provider with capacity     | configure a provider (docs/PROVIDERS.md) |

Every run is recorded in `cron_executions` (endpoint, status, duration,
result JSON, duplicate count) and visible via `GET /api/audit?action=cron.*`.

## Verifying from the command line

```bash
curl -X POST "https://<your-worker>/api/cron/dispatch" \
  -H "Authorization: Bearer $CRON_SECRET"
```

Expected: `200` with `activatedCampaigns`/`enqueuedRecipients` on the first
call of a minute, `200 { duplicate: true }` on immediate repeats, `401`
without the header.
