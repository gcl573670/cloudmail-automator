import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  authed,
  bootstrapAdmin,
  call,
  configureSendable,
  type AuthSession,
} from './helpers';

describe('capacity, quotas and settings safety', () => {
  let session: AuthSession;

  beforeAll(async () => {
    await applyMigrations();
    session = await bootstrapAdmin();
    await configureSendable(500);
  });

  it('reports verified capacity and the shortfall instead of the raw target', async () => {
    const res = await authed(session, '/api/providers/capacity');
    expect(res.status).toBe(200);
    const report = res.body.data;

    expect(report.targetDailyLimit).toBe(3000);
    expect(report.maxDailyLimit).toBe(6000);
    // Only Brevo is enabled with a configured local limit of 500.
    expect(report.verifiedCapacity).toBe(500);
    expect(report.shortfall).toBe(2500);
    expect(report.notes.some((n: string) => n.includes('2,500') || n.includes('2500'))).toBe(true);

    // Providers without limits must never count as capacity.
    const ses = report.providers.find((p: any) => p.slug === 'ses');
    expect(ses.availableToday).toBe(0);
    expect(ses.capacitySource).toBe('unknown');
  });

  it('never reports verified capacity above the configured local limits', async () => {
    const res = await authed(session, '/api/providers/capacity');
    const report = res.body.data;
    const brevo = report.providers.find((p: any) => p.slug === 'brevo');
    expect(brevo.availableToday).toBeLessThanOrEqual(brevo.dailyLimit);
    expect(report.verifiedCapacity).toBeLessThanOrEqual(report.maxDailyLimit + 0); // sanity
  });

  it('updates capacity when a provider limit changes', async () => {
    const patch = await authed(session, '/api/providers/provider_brevo', {
      method: 'PATCH',
      body: { dailyLimit: 900 },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.data.provider.dailyLimit).toBe(900);

    const res = await authed(session, '/api/providers/capacity');
    const used = res.body.data.usedToday;
    expect(res.body.data.verifiedCapacity).toBe(900 - used);

    // Restore for other assertions in this file.
    await authed(session, '/api/providers/provider_brevo', {
      method: 'PATCH',
      body: { dailyLimit: 500 },
    });
  });

  it('rejects two providers sharing the same priority', async () => {
    const res = await authed(session, '/api/providers/provider_resend', {
      method: 'PATCH',
      body: { priority: 10 }, // Brevo already uses 10
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.field).toBe('priority');
  });

  it('exposes provider credentials only as a secret reference', async () => {
    const res = await authed(session, '/api/providers');
    const brevo = res.body.data.items.find((p: any) => p.slug === 'brevo');
    expect(brevo.secretRef).toBe('BREVO_API_KEY');
    expect(brevo.hasCredential).toBe(true);
    expect(JSON.stringify(brevo)).not.toContain('test-brevo-api-key');
  });

  it('requires confirmation to raise the daily target above the maximum', async () => {
    const tooHigh = await authed(session, '/api/settings', {
      method: 'PATCH',
      body: { targetDailyLimit: 9000 },
    });
    expect(tooHigh.status).toBe(409);
    expect(tooHigh.body.error.details.requiresConfirm).toBe(true);

    const confirmed = await authed(session, '/api/settings', {
      method: 'PATCH',
      body: { targetDailyLimit: 9000, confirm: true },
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.settings.targetDailyLimit).toBe(9000);
    expect(confirmed.body.data.settings.maxDailyLimit).toBe(9000);

    // Restore defaults.
    await authed(session, '/api/settings', {
      method: 'PATCH',
      body: { targetDailyLimit: 3000, maxDailyLimit: 6000 },
    });
  });

  it('toggles the emergency stop with a reason recorded in the audit log', async () => {
    const on = await authed(session, '/api/settings/emergency-stop', {
      method: 'POST',
      body: { enabled: true, reason: 'incident drill' },
    });
    expect(on.status).toBe(200);
    expect(on.body.data.settings.emergencyStop).toBe(true);

    const audit = await authed(session, '/api/audit?action=settings.emergency_stop_on');
    expect(audit.body.data.total).toBeGreaterThanOrEqual(1);
    expect(audit.body.data.items[0].metadata.reason).toBe('incident drill');

    const off = await authed(session, '/api/settings/emergency-stop', {
      method: 'POST',
      body: { enabled: false, reason: 'drill over' },
    });
    expect(off.body.data.settings.emergencyStop).toBe(false);
  });

  it('returns dashboard stats with capacity and 30 days of history', async () => {
    const res = await authed(session, '/api/dashboard/stats');
    expect(res.status).toBe(200);
    const stats = res.body.data;
    expect(stats.contacts).toHaveProperty('total');
    expect(stats.campaigns).toHaveProperty('draft');
    expect(stats.capacity.targetDailyLimit).toBe(3000);
    expect(stats.capacity.providers.length).toBeGreaterThan(0);
    expect(stats.history).toHaveLength(30);
    expect(Array.isArray(stats.activity)).toBe(true);
  });

  it('rate limits authenticated writes with the shared limiter', async () => {
    // Burn the per-IP write budget (60/min) from a dedicated IP key so this
    // cannot starve other test files.
    const ip = '198.51.100.77';
    let sawLimit = false;
    for (let i = 0; i < 70; i += 1) {
      const res = await call('/api/settings', {
        method: 'PATCH',
        headers: { ...session.headers, 'x-forwarded-for': ip },
        body: JSON.stringify({ timezone: 'UTC' }),
      });
      if (res.status === 429) {
        sawLimit = true;
        break;
      }
    }
    expect(sawLimit).toBe(true);
  });
});
