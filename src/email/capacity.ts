import type { Env } from '../env';
import { getSettings, type AppSettings } from '../database/settings';
import {
  listProviders,
  totalSentOnDay,
  totalSentInMonth,
  sentTodayForProviders,
  type ProviderView,
} from './providerRepo';
import { isMicrosoftSlug } from './registry';
import { referenceLimitsFor, type MicrosoftReferenceLimits } from '../microsoft/accountTypes';
import { monthIso, todayIso } from '../lib/ids';

export interface ProviderCapacity {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  hasCredential: boolean;
  healthStatus: string;
  dailyLimit: number | null;
  sentToday: number;
  remainingToday: number | null;
  monthlyLimit: number | null;
  sentThisMonth: number;
  remainingThisMonth: number | null;
  rateLimitPerMinute: number | null;
  /**
   * Conservative number of messages this provider may still send today.
   * `0` when the provider is unusable or has no configured limit — unknown
   * capacity is never counted as available capacity.
   */
  availableToday: number;
  capacitySource: 'local_limit' | 'documented_quota' | 'unknown';
  /**
   * Microsoft only: the documented limits for this account type, shown for
   * context. NEVER added to `verifiedCapacity` — a local `dailyLimit` is
   * still the only thing that makes a provider count as capacity.
   */
  referenceLimits: MicrosoftReferenceLimits | null;
  /** Active provider-specific throttle window, if any. */
  throttleUntil: string | null;
  throttleReason: string | null;
  verifiedAt: string | null;
}

/**
 * Aggregate view of every enabled Microsoft provider. Multiple Microsoft
 * accounts are never rotated to multiply throughput: the effective ceiling is
 * the most conservative configured Microsoft daily limit, and an enforcement
 * hold on any Microsoft account stops all of them.
 */
export interface MicrosoftAggregate {
  providerCount: number;
  configuredCeiling: number | null;
  sentToday: number;
  remaining: number | null;
  holdActive: boolean;
  holdUntil: string | null;
  holdReason: string | null;
}

export interface CapacityReport {
  targetDailyLimit: number;
  maxDailyLimit: number;
  usedToday: number;
  remainingToday: number;
  sentThisMonth: number;
  /** Sum of `availableToday` across usable providers. */
  verifiedCapacity: number;
  /** How far the target is above verified capacity (0 when covered). */
  shortfall: number;
  budgetUsd: number;
  estimatedMonthlyCostUsd: number;
  emergencyStop: boolean;
  globalPause: boolean;
  providers: ProviderCapacity[];
  /**
   * `null` when no Microsoft provider is enabled. Reference limits are
   * displayed but never counted as capacity (see {@link ProviderCapacity}).
   */
  microsoftAggregate: MicrosoftAggregate | null;
  notes: string[];
}

/** Local safety limits (never claims more than the user configured). */
function availableFor(provider: ProviderView): {
  available: number;
  source: ProviderCapacity['capacitySource'];
} {
  if (!provider.enabled || !provider.hasCredential) {
    return { available: 0, source: 'unknown' };
  }
  if (provider.healthStatus === 'unhealthy') {
    return { available: 0, source: 'unknown' };
  }
  if (provider.dailyLimit !== null && provider.dailyLimit > 0) {
    return {
      available: Math.max(0, provider.dailyLimit - provider.sentToday),
      source: 'local_limit',
    };
  }
  return { available: 0, source: 'unknown' };
}

/**
 * Builds the capacity report shown on the dashboard and used by the send
 * engine. Reports a **shortfall** instead of promising volume that no
 * verified provider configuration supports.
 */
export async function buildCapacityReport(
  env: Env,
  settings?: AppSettings,
): Promise<CapacityReport> {
  const cfg = settings ?? (await getSettings(env.DB));
  const providers = await listProviders(env.DB, env);
  const usedToday = await totalSentOnDay(env.DB);
  const sentThisMonth = await totalSentInMonth(env.DB);

  const notes: string[] = [];
  const capacities: ProviderCapacity[] = [];
  let verifiedCapacity = 0;

  for (const provider of providers) {
    const { available, source } = availableFor(provider);
    verifiedCapacity += available;

    const remainingThisMonth =
      provider.monthlyLimit === null
        ? null
        : Math.max(0, provider.monthlyLimit - provider.sentThisMonth);

    const config = provider.config as Record<string, unknown>;
    const referenceLimits = isMicrosoftSlug(provider.slug)
      ? referenceLimitsFor(
          (config.accountType as never) ?? null,
          (config.referenceLimits as never) ?? null,
        )
      : null;

    capacities.push({
      id: provider.id,
      slug: provider.slug,
      name: provider.name,
      enabled: provider.enabled,
      hasCredential: provider.hasCredential,
      healthStatus: provider.healthStatus,
      dailyLimit: provider.dailyLimit,
      sentToday: provider.sentToday,
      remainingToday: provider.remainingToday,
      monthlyLimit: provider.monthlyLimit,
      sentThisMonth: provider.sentThisMonth,
      remainingThisMonth,
      rateLimitPerMinute: provider.rateLimitPerMinute,
      availableToday: available,
      capacitySource: source,
      referenceLimits,
      throttleUntil: provider.throttleUntil,
      throttleReason: provider.throttleReason,
      verifiedAt: provider.verifiedAt,
    });

    if (!provider.enabled) {
      notes.push(`${provider.name} is disabled and contributes no capacity.`);
    } else if (!provider.hasCredential) {
      notes.push(`${provider.name} has no API credential configured (Worker secret missing).`);
    } else if (provider.dailyLimit === null) {
      notes.push(
        `${provider.name} has no local daily limit configured, so it is excluded from verified capacity.`,
      );
    }

    if (referenceLimits && referenceLimits.dailyRecipients !== null) {
      notes.push(
        `${provider.name}: the documented ${referenceLimits.dailyRecipients.toLocaleString()} recipients/day ` +
          `for "${referenceLimits.label}" is a reference limit, not available capacity — set a local daily limit to count it.`,
      );
    }
    if (provider.throttleUntil && Date.parse(provider.throttleUntil) > Date.now()) {
      notes.push(
        `${provider.name} is throttled until ${provider.throttleUntil} (${provider.throttleReason ?? 'provider limit'}).`,
      );
    }
  }

  // Provider-reported quota (SES) is shown when available but only replaces
  // the local limit when the local limit is absent AND the provider is usable.
  for (const capacity of capacities) {
    if (capacity.capacitySource === 'unknown' && capacity.healthStatus === 'healthy') {
      notes.push(
        `${capacity.name} is healthy but has no configured daily limit; set one to count it towards capacity.`,
      );
    }
  }

  const remainingToday = Math.max(0, cfg.targetDailyLimit - usedToday);
  const shortfall = Math.max(0, cfg.targetDailyLimit - verifiedCapacity);

  // --- Microsoft aggregate (no account rotation) ---------------------------
  const microsoftRows = providers.filter((provider) => isMicrosoftSlug(provider.slug));
  let microsoftAggregate: MicrosoftAggregate | null = null;
  if (microsoftRows.length > 0) {
    const configuredLimits = microsoftRows
      .filter((provider) => provider.enabled)
      .map((provider) => provider.dailyLimit)
      .filter((value): value is number => value !== null && value > 0);
    const ceiling = configuredLimits.length > 0 ? Math.min(...configuredLimits) : null;
    const sentToday = await sentTodayForProviders(
      env.DB,
      microsoftRows.map((provider) => provider.id),
    );

    // An enforcement hold on ANY Microsoft account holds ALL of them.
    const now = Date.now();
    const hold =
      microsoftRows
        .filter(
          (provider) =>
            provider.throttleUntil !== null &&
            Date.parse(provider.throttleUntil) > now &&
            (provider.throttleReason === 'policy_blocked' ||
              provider.throttleReason === 'quota_exceeded'),
        )
        .sort((a, b) => Date.parse(b.throttleUntil!) - Date.parse(a.throttleUntil!))[0] ?? null;

    microsoftAggregate = {
      providerCount: microsoftRows.length,
      configuredCeiling: ceiling,
      sentToday,
      remaining: ceiling === null ? null : Math.max(0, ceiling - sentToday),
      holdActive: hold !== null,
      holdUntil: hold?.throttleUntil ?? null,
      holdReason: hold?.throttleReason ?? null,
    };

    notes.push(
      `Microsoft 365: ${microsoftRows.length} account(s) share one aggregate ceiling ` +
        `(most conservative configured limit = ${ceiling === null ? 'none configured' : ceiling.toLocaleString()}). ` +
        'Microsoft accounts are never rotated to continue past a limit or enforcement hold.',
    );
    if (hold) {
      notes.push(
        `Microsoft enforcement hold active (${hold.throttleReason}) until ${hold.throttleUntil}: all Microsoft sending is paused.`,
      );
    }
  }

  if (shortfall > 0) {
    notes.push(
      `Verified provider capacity covers ${verifiedCapacity.toLocaleString()} of the ${cfg.targetDailyLimit.toLocaleString()} daily target. ` +
        `The remaining ${shortfall.toLocaleString()} would require additional free-tier provider capacity or a paid plan — no quota is assumed.`,
    );
  }
  if (cfg.emergencyStop) {
    notes.push('Emergency stop is active: all sending is blocked.');
  }
  if (cfg.globalPause) {
    notes.push('Global pause is active: queued campaigns are held.');
  }

  // Rough cost model: free allowances cost $0; anything beyond is reported as
  // unknown rather than silently assumed to be free.
  const estimatedMonthlyCostUsd = cfg.monthlyBudgetUsd > 0 ? cfg.monthlyBudgetUsd : 0;

  return {
    targetDailyLimit: cfg.targetDailyLimit,
    maxDailyLimit: cfg.maxDailyLimit,
    usedToday,
    remainingToday: Math.min(remainingToday, Math.max(0, cfg.targetDailyLimit - usedToday)),
    sentThisMonth,
    verifiedCapacity,
    shortfall,
    budgetUsd: cfg.monthlyBudgetUsd,
    estimatedMonthlyCostUsd,
    emergencyStop: cfg.emergencyStop,
    globalPause: cfg.globalPause,
    providers: capacities,
    microsoftAggregate,
    notes: [...new Set(notes)],
  };
}

export type SendBlockReason =
  | 'emergency_stop'
  | 'global_pause'
  | 'daily_limit_reached'
  | 'no_provider_capacity'
  | 'sending_window';

/** Cheap pre-flight check used before claiming any work. */
export async function checkSendAllowed(
  env: Env,
  settings?: AppSettings,
): Promise<{ allowed: boolean; reason: SendBlockReason | null; report: CapacityReport }> {
  const report = await buildCapacityReport(env, settings);

  if (report.emergencyStop) {
    return { allowed: false, reason: 'emergency_stop', report };
  }
  if (report.globalPause) {
    return { allowed: false, reason: 'global_pause', report };
  }
  if (report.usedToday >= report.targetDailyLimit) {
    return { allowed: false, reason: 'daily_limit_reached', report };
  }
  if (report.verifiedCapacity <= 0) {
    return { allowed: false, reason: 'no_provider_capacity', report };
  }

  const cfg = settings ?? (await getSettings(env.DB));
  if (!isWithinSendingWindow(cfg)) {
    return { allowed: false, reason: 'sending_window', report };
  }

  return { allowed: true, reason: null, report };
}

/**
 * Local-time sending window check. Prevents mail being delivered at 03:00
 * because a cron tick happened to fire.
 */
export function isWithinSendingWindow(settings: AppSettings, at = new Date()): boolean {
  const { sendingWindowStart, sendingWindowEnd, timezone } = settings;
  if (!sendingWindowStart || !sendingWindowEnd) {
    return true;
  }
  const local = formatInTimezone(at, timezone);
  const current = local.slice(11, 16);
  const start = sendingWindowStart;
  const end = sendingWindowEnd;

  if (start === end) {
    return true;
  }
  if (start < end) {
    return current >= start && current < end;
  }
  // Window crosses midnight (e.g. 22:00 -> 06:00).
  return current >= start || current < end;
}

function formatInTimezone(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/** Today's date in the configured timezone (used for quota bucketing). */
export function quotaDay(settings: AppSettings, at = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: settings.timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
    return parts;
  } catch {
    return todayIso(at);
  }
}

export { monthIso, todayIso };
