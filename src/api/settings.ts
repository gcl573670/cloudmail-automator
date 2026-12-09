import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { getSettings, updateSettings } from '../database/settings';
import { conflict } from '../lib/errors';
import { audit } from '../security/audit';
import { getAuth, ok, readJsonBody, clientIp, requireAuth } from './helpers';

/**
 * Platform settings (`/api/settings`).
 *
 * Safety switches (emergency stop, global pause) live here as well — they are
 * the single place an operator can halt all sending immediately.
 */
export const settingsRoutes = new Hono<AppEnv>();

settingsRoutes.use('*', requireAuth());

const settingsPatchSchema = z.object({
  targetDailyLimit: z.number().int().min(0).max(1_000_000).optional(),
  maxDailyLimit: z.number().int().min(0).max(1_000_000).optional(),
  emergencyStop: z.boolean().optional(),
  globalPause: z.boolean().optional(),
  defaultSenderName: z.string().max(200).optional(),
  defaultSenderEmail: z.string().max(320).optional(),
  replyTo: z.string().max(320).optional(),
  sendingWindowStart: z
    .string()
    .regex(/^\d{2}:\d{2}$/, 'Use HH:MM format.')
    .optional(),
  sendingWindowEnd: z
    .string()
    .regex(/^\d{2}:\d{2}$/, 'Use HH:MM format.')
    .optional(),
  timezone: z.string().max(80).optional(),
  monthlyBudgetUsd: z.number().min(0).max(1_000_000).optional(),
  costAlertThresholdUsd: z.number().min(0).max(1_000_000).optional(),
  deliveryLogRetentionDays: z.number().int().min(7).max(3650).optional(),
  /** Required when `targetDailyLimit` would exceed `maxDailyLimit`. */
  confirm: z.boolean().optional(),
});

settingsRoutes.get('/', async (c) => {
  const settings = await getSettings(c.env.DB);
  return ok(c, { settings });
});

settingsRoutes.patch('/', async (c) => {
  const body = await readJsonBody(c, settingsPatchSchema.parse);
  const { confirm, ...patch } = body;

  const current = await getSettings(c.env.DB);
  const target = patch.targetDailyLimit ?? current.targetDailyLimit;
  const max = patch.maxDailyLimit ?? current.maxDailyLimit;

  if (target > max && patch.targetDailyLimit !== undefined) {
    if (patch.maxDailyLimit === undefined && confirm !== true) {
      throw conflict('Raising the daily target above the maximum limit requires confirmation.', {
        requiresConfirm: true,
        maxDailyLimit: current.maxDailyLimit,
      });
    }
    // Confirmed: the operator explicitly asked to raise the ceiling too.
    // Without this, `updateSettings` would clamp the target straight back
    // down and silently ignore the request.
    if (patch.maxDailyLimit === undefined) {
      patch.maxDailyLimit = target;
    }
  }

  const settings = await updateSettings(c.env.DB, patch, getAuth(c).user.id);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'settings.updated',
    targetType: 'settings',
    targetId: 'system',
    metadata: { changed: Object.keys(patch) },
    ipAddress: clientIp(c),
  });

  return ok(c, { settings });
});

const emergencySchema = z.object({
  enabled: z.boolean(),
  reason: z.string().min(1, 'A reason is required.').max(500),
});

settingsRoutes.post('/emergency-stop', async (c) => {
  const body = await readJsonBody(c, emergencySchema.parse);
  const settings = await updateSettings(
    c.env.DB,
    { emergencyStop: body.enabled },
    getAuth(c).user.id,
  );

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: body.enabled ? 'settings.emergency_stop_on' : 'settings.emergency_stop_off',
    targetType: 'settings',
    targetId: 'emergencyStop',
    metadata: { reason: body.reason },
    ipAddress: clientIp(c),
  });

  return ok(c, { settings });
});

const pauseSchema = z.object({
  paused: z.boolean(),
  reason: z.string().min(1, 'A reason is required.').max(500),
});

settingsRoutes.post('/global-pause', async (c) => {
  const body = await readJsonBody(c, pauseSchema.parse);
  const settings = await updateSettings(c.env.DB, { globalPause: body.paused }, getAuth(c).user.id);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: body.paused ? 'settings.global_pause_on' : 'settings.global_pause_off',
    targetType: 'settings',
    targetId: 'globalPause',
    metadata: { reason: body.reason },
    ipAddress: clientIp(c),
  });

  return ok(c, { settings });
});
