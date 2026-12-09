/**
 * Runtime environment for the CloudMail Automator Worker.
 *
 * Everything the Worker needs is declared here so that no code has to guess
 * about binding names. Secrets are optional at the type level (so local
 * development and tests can run without them) but are validated at runtime by
 * `requireSecret()` before any sensitive operation.
 */
export interface Env {
  // --- Bindings -------------------------------------------------------------
  /** Primary datastore: contacts, campaigns, templates, jobs, audit logs. */
  DB: D1Database;
  /** Object storage for template assets, imports/exports and uploads. */
  R2: R2Bucket;
  /** Low-frequency runtime flags (global pause, rate-limit markers). */
  FLAGS: KVNamespace;
  /** Built dashboard served as static assets. */
  ASSETS: Fetcher;
  /** Optional Cloudflare Queue producer (only when QUEUE_MODE="cloudflare"). */
  CAMPAIGN_QUEUE?: Queue;

  // --- Non-secret variables (wrangler.toml [vars]) ---------------------------
  ENVIRONMENT: string;
  APP_URL: string;
  TARGET_DAILY_SEND_LIMIT: string;
  MAX_DAILY_SEND_LIMIT: string;
  QUEUE_MODE: string;
  PROCESS_BATCH_SIZE: string;
  MAX_DELIVERY_ATTEMPTS: string;

  // --- Secrets (Cloudflare Worker secrets / test bindings) -------------------
  /** Signs session cookies, CSRF tokens and unsubscribe tokens. */
  SESSION_SECRET?: string;
  /** Bearer token required by every /api/cron/* endpoint. */
  CRON_SECRET?: string;
  /** Single-use token that enables first-administrator creation. */
  SETUP_ADMIN_TOKEN?: string;
  /** Provider API credentials (absent = provider disabled). */
  BREVO_API_KEY?: string;
  RESEND_API_KEY?: string;
  MAILJET_API_KEY?: string;
  MAILJET_SECRET_KEY?: string;
  SMTP2GO_API_KEY?: string;
  AWS_SES_ACCESS_KEY_ID?: string;
  AWS_SES_SECRET_ACCESS_KEY?: string;
  AWS_SES_REGION?: string;
  /** Microsoft Graph (Entra app registration) — Graph transport. */
  MS_CLIENT_ID?: string;
  MS_CLIENT_SECRET?: string;
  /** Microsoft 365 / Outlook SMTP AUTH — SMTP transport. */
  MS_SMTP_USERNAME?: string;
  MS_SMTP_PASSWORD?: string;
  /** Optional inbound webhook signing secrets. */
  BREVO_WEBHOOK_SECRET?: string;
  MAILJET_WEBHOOK_SECRET?: string;
}

export type { Env as default };
