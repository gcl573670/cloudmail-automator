import { Hono } from 'hono';
import type { AppEnv } from '../lib/context';
import { all, first } from '../database/db';
import { listAudit } from '../security/audit';
import { countSuppressions } from '../compliance/suppression';
import { contactStats } from '../contacts/repository';
import { campaignStatusCounts } from '../campaigns/repository';
import { totalSentInMonth, totalSentOnDay } from '../email/providerRepo';
import { buildCapacityReport } from '../email/capacity';
import { getSettings } from '../database/settings';
import { ok, requireAuth } from './helpers';

/**
 * Dashboard overview (`GET /api/dashboard/stats`).
 *
 * One round-trip powers the landing page: counters, the honest capacity
 * view, recent activity and 30 days of send history.
 */
export const dashboardRoutes = new Hono<AppEnv>();

dashboardRoutes.use('*', requireAuth());

dashboardRoutes.get('/stats', async (c) => {
  const db = c.env.DB;

  const [contacts, campaigns, capacity, settings, activityPage] = await Promise.all([
    contactStats(db),
    campaignStatusCounts(db),
    buildCapacityReport(c.env),
    getSettings(db),
    listAudit(db, { page: 1, pageSize: 20 }),
  ]);
  const suppressed = await countSuppressions(db);

  const listTotal = await first<{ n: number }>(db, `SELECT count(*) AS n FROM email_lists`);

  // --- sending totals -------------------------------------------------------
  const sentToday = await totalSentOnDay(db);
  const sentThisMonth = await totalSentInMonth(db);

  const eventCount = async (event: string): Promise<number> => {
    const row = await first<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM delivery_logs WHERE event = ?`,
      [event],
    );
    return row?.n ?? 0;
  };

  const [delivered, bounced, complained, unsubscribedEvents] = await Promise.all([
    eventCount('delivered'),
    eventCount('bounce'),
    eventCount('complaint'),
    eventCount('unsubscribe'),
  ]);

  // --- 30-day history (gaps filled with zeros) ------------------------------
  const sentRows = await all<{ day: string; n: number }>(
    db,
    `SELECT substr(usage_day, 1, 10) AS day, SUM(sent_count) AS n
       FROM provider_usage
      WHERE usage_day >= ?
      GROUP BY day`,
    [daysAgoIso(29)],
  );
  const logRows = await all<{ day: string; event: string; n: number }>(
    db,
    `SELECT substr(occurred_at, 1, 10) AS day, event, count(*) AS n
       FROM delivery_logs
      WHERE occurred_at >= ? AND event IN ('delivered', 'bounce')
      GROUP BY day, event`,
    [daysAgoIso(29)],
  );

  const sentByDay = new Map(sentRows.map((r) => [r.day.slice(0, 10), r.n]));
  const deliveredByDay = new Map<string, number>();
  const bouncedByDay = new Map<string, number>();
  for (const row of logRows) {
    if (row.event === 'delivered') {
      deliveredByDay.set(row.day, (deliveredByDay.get(row.day) ?? 0) + row.n);
    } else {
      bouncedByDay.set(row.day, (bouncedByDay.get(row.day) ?? 0) + row.n);
    }
  }

  const history = [];
  for (let i = 29; i >= 0; i -= 1) {
    const day = daysAgoIso(i).slice(0, 10);
    history.push({
      day,
      sent: sentByDay.get(day) ?? 0,
      delivered: deliveredByDay.get(day) ?? 0,
      bounced: bouncedByDay.get(day) ?? 0,
    });
  }

  // --- campaign performance (most recent first) -----------------------------
  const perfRows = await all<{
    id: string;
    name: string;
    status: string;
    sent: number;
    failed: number;
  }>(
    db,
    `SELECT c.id, c.name, c.status, c.sent_count AS sent, c.failed_count AS failed
       FROM campaigns c
      ORDER BY c.created_at DESC
      LIMIT 10`,
  );

  const campaignPerformance = [];
  for (const row of perfRows) {
    const deliveredRow = await first<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM delivery_logs WHERE campaign_id = ? AND event = 'delivered'`,
      [row.id],
    );
    const bounceRow = await first<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM delivery_logs WHERE campaign_id = ? AND event = 'bounce'`,
      [row.id],
    );
    campaignPerformance.push({
      campaignId: row.id,
      name: row.name,
      status: row.status,
      sent: row.sent,
      failed: row.failed,
      delivered: deliveredRow?.n ?? 0,
      bounced: bounceRow?.n ?? 0,
    });
  }

  return ok(c, {
    contacts: {
      total: contacts.total,
      active: contacts.subscribed,
      unsubscribed: contacts.unsubscribed,
      suppressed,
      pending: contacts.pending,
    },
    lists: { total: listTotal?.n ?? 0 },
    campaigns,
    sending: {
      sentToday,
      sentThisMonth,
      delivered,
      bounced,
      complained,
      unsubscribed: unsubscribedEvents,
    },
    capacity: {
      targetDailyLimit: capacity.targetDailyLimit,
      maxDailyLimit: capacity.maxDailyLimit,
      usedToday: capacity.usedToday,
      remainingToday: capacity.remainingToday,
      emergencyStop: settings.emergencyStop,
      globalPause: settings.globalPause,
      verifiedCapacity: capacity.verifiedCapacity,
      shortfall: capacity.shortfall,
      providers: capacity.providers.map((p) => ({
        slug: p.slug,
        name: p.name,
        enabled: p.enabled,
        hasCredential: p.hasCredential,
        healthStatus: p.healthStatus,
        sentToday: p.sentToday,
        dailyLimit: p.dailyLimit,
        remainingToday: p.remainingToday,
        estimatedCapacity: p.availableToday,
      })),
      notes: capacity.notes,
    },
    activity: activityPage.items.map((item) => ({
      id: item.id,
      action: item.action,
      actorType: item.actorType,
      targetType: item.targetType,
      targetId: item.targetId,
      metadata: item.metadata,
      createdAt: item.createdAt,
    })),
    history,
    campaignPerformance,
  });
});

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}
