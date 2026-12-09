import { all, first, run } from '../database/db';
import { nowIso } from '../lib/ids';

/**
 * Typed access to `system_settings`.
 *
 * Every setting is stored as its own row (key = setting name, value = JSON) so
 * hot flags such as `emergencyStop` can be read without loading everything.
 */
export interface AppSettings {
  targetDailyLimit: number;
  maxDailyLimit: number;
  emergencyStop: boolean;
  globalPause: boolean;
  defaultSenderName: string;
  defaultSenderEmail: string;
  replyTo: string;
  sendingWindowStart: string;
  sendingWindowEnd: string;
  timezone: string;
  monthlyBudgetUsd: number;
  costAlertThresholdUsd: number;
  deliveryLogRetentionDays: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  targetDailyLimit: 3000,
  maxDailyLimit: 6000,
  emergencyStop: false,
  globalPause: false,
  defaultSenderName: '',
  defaultSenderEmail: '',
  replyTo: '',
  sendingWindowStart: '08:00',
  sendingWindowEnd: '20:00',
  timezone: 'UTC',
  monthlyBudgetUsd: 0,
  costAlertThresholdUsd: 0,
  deliveryLogRetentionDays: 90,
};

type SettingKey = keyof AppSettings;

const NUMERIC_KEYS = new Set<SettingKey>([
  'targetDailyLimit',
  'maxDailyLimit',
  'monthlyBudgetUsd',
  'costAlertThresholdUsd',
  'deliveryLogRetentionDays',
]);

const BOOLEAN_KEYS = new Set<SettingKey>(['emergencyStop', 'globalPause']);

export async function getSettingValue(
  db: D1Database,
  key: SettingKey,
): Promise<AppSettings[SettingKey] | null> {
  const row = await first<{ value: string }>(
    db,
    `SELECT value FROM system_settings WHERE key = ?`,
    [key],
  );
  if (!row) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.value) as AppSettings[SettingKey];
    return parsed;
  } catch {
    return null;
  }
}

export async function getSettings(db: D1Database): Promise<AppSettings> {
  const rows = await all<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM system_settings`,
  );
  const settings: AppSettings = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    if (!(row.key in DEFAULT_SETTINGS)) {
      continue;
    }
    try {
      const parsed = JSON.parse(row.value) as never;
      (settings as unknown as Record<string, unknown>)[row.key] = parsed;
    } catch {
      /* ignore malformed values and keep the default */
    }
  }
  return settings;
}

/** Reads a single flag cheaply (used on the hot cron paths). */
export async function isEmergencyStopped(db: D1Database): Promise<boolean> {
  return (await getSettingValue(db, 'emergencyStop')) === true;
}

export async function isGlobalPaused(db: D1Database): Promise<boolean> {
  return (await getSettingValue(db, 'globalPause')) === true;
}

export async function setSetting(
  db: D1Database,
  key: SettingKey,
  value: AppSettings[SettingKey],
  updatedBy?: string | null,
): Promise<void> {
  await run(
    db,
    `INSERT INTO system_settings (key, value, updated_at, updated_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [key, JSON.stringify(value), nowIso(), updatedBy ?? null],
  );
}

export async function updateSettings(
  db: D1Database,
  patch: Partial<AppSettings>,
  updatedBy?: string | null,
): Promise<AppSettings> {
  const current = await getSettings(db);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || !(key in DEFAULT_SETTINGS)) {
      continue;
    }
    const typedKey = key as SettingKey;
    let normalized: AppSettings[SettingKey] = value as AppSettings[SettingKey];

    if (NUMERIC_KEYS.has(typedKey)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        continue;
      }
      normalized = (
        typedKey === 'targetDailyLimit' || typedKey === 'maxDailyLimit' ? Math.floor(n) : n
      ) as AppSettings[SettingKey];
    } else if (BOOLEAN_KEYS.has(typedKey)) {
      normalized = Boolean(value) as AppSettings[SettingKey];
    } else if (typeof value === 'string') {
      normalized = value.trim() as AppSettings[SettingKey];
    }

    await setSetting(db, typedKey, normalized, updatedBy);
    (current as unknown as Record<string, unknown>)[typedKey] = normalized;
  }

  // Keep the invariant target <= max so the dashboard never shows nonsense.
  if (current.targetDailyLimit > current.maxDailyLimit) {
    current.targetDailyLimit = current.maxDailyLimit;
    await setSetting(db, 'targetDailyLimit', current.targetDailyLimit, updatedBy);
  }

  return current;
}
