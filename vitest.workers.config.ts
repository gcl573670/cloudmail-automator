import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

/**
 * Tests executed inside the real Cloudflare Workers runtime (workerd) with a
 * local Miniflare D1 / R2 / KV instance. Bindings and variables come straight
 * from `wrangler.toml` so the tested configuration matches production.
 *
 * Run with: npm run test:workers
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          ENVIRONMENT: 'test',
          APP_URL: 'http://localhost:8787',
          TARGET_DAILY_SEND_LIMIT: '3000',
          MAX_DAILY_SEND_LIMIT: '6000',
          QUEUE_MODE: 'd1',
          PROCESS_BATCH_SIZE: '25',
          MAX_DELIVERY_ATTEMPTS: '4',
          // Test-only secrets. Real secrets live in Cloudflare Worker secrets.
          SESSION_SECRET: 'test-session-secret-value-please-do-not-reuse',
          CRON_SECRET: 'test-cron-secret-value',
          SETUP_ADMIN_TOKEN: 'test-setup-admin-token',
          // Webhook signing secrets so signature verification is testable.
          BREVO_WEBHOOK_SECRET: 'test-brevo-webhook-secret',
          MAILJET_WEBHOOK_SECRET: 'test-mailjet-webhook-secret',
          // Provider credential so adapter tests can run with a mocked fetch.
          BREVO_API_KEY: 'test-brevo-api-key',
          // Microsoft test credentials: the Graph transport needs an Entra app
          // registration and the SMTP transport needs mailbox credentials.
          // Nothing ever talks to Microsoft in tests — all HTTP is mocked.
          MS_CLIENT_ID: 'test-ms-client-id',
          MS_CLIENT_SECRET: 'test-ms-client-secret',
          MS_SMTP_USERNAME: 'mailer@example.test',
          MS_SMTP_PASSWORD: 'test-ms-smtp-password',
        },
      },
    }),
  ],
  test: {
    include: ['tests/workers/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
