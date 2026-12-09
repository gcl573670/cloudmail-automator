import { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import { useApp } from '../lib/app-context';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Select } from '../components/Input';
import { Badge } from '../components/Badge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { LoadingBlock } from '../components/Spinner';
import { useToast } from '../components/Toast';
import type { Settings } from '../lib/types';

const TIMEZONES = [
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Australia/Sydney',
];

interface FormState {
  targetDailyLimit: string;
  maxDailyLimit: string;
  defaultSenderName: string;
  defaultSenderEmail: string;
  replyTo: string;
  sendingWindowStart: string;
  sendingWindowEnd: string;
  timezone: string;
  monthlyBudgetUsd: string;
  costAlertThresholdUsd: string;
}

function toForm(settings: Settings): FormState {
  return {
    targetDailyLimit: String(settings.targetDailyLimit),
    maxDailyLimit: String(settings.maxDailyLimit),
    defaultSenderName: settings.defaultSenderName,
    defaultSenderEmail: settings.defaultSenderEmail,
    replyTo: settings.replyTo,
    sendingWindowStart: settings.sendingWindowStart,
    sendingWindowEnd: settings.sendingWindowEnd,
    timezone: settings.timezone,
    monthlyBudgetUsd: String(settings.monthlyBudgetUsd),
    costAlertThresholdUsd: String(settings.costAlertThresholdUsd),
  };
}

export default function SettingsPage() {
  const toast = useToast();
  const { refreshSettings } = useApp();
  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [action, setAction] = useState<'emergency' | 'pause' | null>(null);
  const [busy, setBusy] = useState(false);

  const current = useAsyncData<{ settings: Settings }>(() => api.get('/settings'), []);

  useEffect(() => {
    if (current.data && !form) {
      setForm(toForm(current.data.settings));
    }
  }, [current.data, form]);

  const settings = current.data?.settings;

  const set = (key: keyof FormState) => (event: { target: { value: string } }) =>
    setForm((prev) => (prev ? { ...prev, [key]: event.target.value } : prev));

  const save = async () => {
    if (!form) return;
    setSaving(true);
    setFormError(null);

    const target = Number.parseInt(form.targetDailyLimit, 10);
    const max = Number.parseInt(form.maxDailyLimit, 10);
    const payload: Record<string, unknown> = {
      targetDailyLimit: Number.isFinite(target) ? target : undefined,
      maxDailyLimit: Number.isFinite(max) ? max : undefined,
      defaultSenderName: form.defaultSenderName.trim(),
      defaultSenderEmail: form.defaultSenderEmail.trim(),
      replyTo: form.replyTo.trim(),
      sendingWindowStart: form.sendingWindowStart,
      sendingWindowEnd: form.sendingWindowEnd,
      timezone: form.timezone,
      monthlyBudgetUsd: Number.parseFloat(form.monthlyBudgetUsd) || 0,
      costAlertThresholdUsd: Number.parseFloat(form.costAlertThresholdUsd) || 0,
    };

    try {
      await api.patch('/settings', payload);
      toast.success('Settings saved');
      await current.reload();
      await refreshSettings();
    } catch (err) {
      // The API rejects a target above the max without confirmation.
      if (errorMessage(err, '').includes('confirmation')) {
        const confirmed = window.confirm(
          'The daily target is above the maximum daily limit. Raise the maximum and save anyway?',
        );
        if (confirmed) {
          try {
            await api.patch('/settings', { ...payload, confirm: true });
            toast.success('Settings saved', 'The maximum daily limit was raised as well.');
            await current.reload();
            await refreshSettings();
            setSaving(false);
            return;
          } catch (retryErr) {
            setFormError(errorMessage(retryErr, 'Could not save the settings.'));
            setSaving(false);
            return;
          }
        }
      }
      setFormError(errorMessage(err, 'Could not save the settings.'));
    } finally {
      setSaving(false);
    }
  };

  const runAction = async (reason: string) => {
    if (!action) return;
    if (!reason.trim()) {
      toast.error('A reason is required.', 'Safety switches must be explained in the audit log.');
      return;
    }
    setBusy(true);
    try {
      if (action === 'emergency') {
        const enabling = !settings?.emergencyStop;
        await api.post('/settings/emergency-stop', { enabled: enabling, reason });
        toast.success(
          enabling ? 'Emergency stop activated' : 'Emergency stop released',
          enabling ? 'All sending is blocked.' : 'Sending may resume.',
        );
      } else {
        const pausing = !settings?.globalPause;
        await api.post('/settings/global-pause', { paused: pausing, reason });
        toast.success(
          pausing ? 'Sending paused globally' : 'Global pause lifted',
          pausing ? 'Queued campaigns are on hold.' : 'Queued campaigns will continue.',
        );
      }
      setAction(null);
      await current.reload();
      await refreshSettings();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not change the switch.'));
    } finally {
      setBusy(false);
    }
  };

  if (current.loading && !settings) {
    return (
      <Card>
        <LoadingBlock label="Loading settings…" />
      </Card>
    );
  }

  if (current.error && !settings) {
    return (
      <Card>
        <p className="text-sm text-red-600">
          {current.error instanceof Error ? current.error.message : 'Could not load settings.'}
        </p>
        <Button className="mt-3" onClick={current.reload}>
          Try again
        </Button>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      {/* Safety switches */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card
          title="Emergency stop"
          description="Blocks every send immediately — activation, cron processing, everything."
          actions={
            settings?.emergencyStop ? (
              <Badge tone="red" dot>
                Active
              </Badge>
            ) : (
              <Badge tone="green" dot>
                Off
              </Badge>
            )
          }
        >
          <p className="text-sm leading-relaxed text-slate-600">
            Use this when something is wrong (bad content, wrong audience, provider incident).
            Campaigns stay intact; only delivery stops.
          </p>
          <Button
            className="mt-4"
            variant={settings?.emergencyStop ? 'success' : 'danger'}
            icon={<Icon name={settings?.emergencyStop ? 'check' : 'ban'} className="h-4 w-4" />}
            onClick={() => setAction('emergency')}
          >
            {settings?.emergencyStop ? 'Release emergency stop' : 'Activate emergency stop'}
          </Button>
        </Card>

        <Card
          title="Global pause"
          description="Holds queued campaigns without cancelling them."
          actions={
            settings?.globalPause ? (
              <Badge tone="amber" dot>
                Paused
              </Badge>
            ) : (
              <Badge tone="green" dot>
                Running
              </Badge>
            )
          }
        >
          <p className="text-sm leading-relaxed text-slate-600">
            A softer switch than the emergency stop: nothing is lost, and queued recipients resume
            as soon as you lift the pause.
          </p>
          <Button
            className="mt-4"
            variant={settings?.globalPause ? 'success' : 'warning'}
            icon={<Icon name={settings?.globalPause ? 'play' : 'pause'} className="h-4 w-4" />}
            onClick={() => setAction('pause')}
          >
            {settings?.globalPause ? 'Resume sending' : 'Pause all sending'}
          </Button>
        </Card>
      </div>

      {/* Sending limits */}
      <Card
        title="Sending limits"
        description="Local safety limits — the platform never exceeds the capacity it can verify."
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField
            label="Target daily send limit"
            hint="Your goal for emails per day (3,000 to start)."
          >
            <Input
              type="number"
              min={0}
              value={form?.targetDailyLimit ?? ''}
              onChange={set('targetDailyLimit')}
            />
          </FormField>
          <FormField
            label="Maximum daily send limit"
            hint="Hard ceiling — never exceeded, even if capacity allows more."
          >
            <Input
              type="number"
              min={0}
              value={form?.maxDailyLimit ?? ''}
              onChange={set('maxDailyLimit')}
            />
          </FormField>
          <FormField label="Sending window start" hint="No mail is delivered before this time.">
            <Input
              type="time"
              value={form?.sendingWindowStart ?? ''}
              onChange={set('sendingWindowStart')}
            />
          </FormField>
          <FormField label="Sending window end" hint="No mail is delivered after this time.">
            <Input
              type="time"
              value={form?.sendingWindowEnd ?? ''}
              onChange={set('sendingWindowEnd')}
            />
          </FormField>
          <FormField label="Timezone" hint="Used for the sending window and quota days.">
            <Select value={form?.timezone ?? 'UTC'} onChange={set('timezone')}>
              {TIMEZONES.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
      </Card>

      {/* Sender defaults */}
      <Card title="Default sender identity" description="Pre-filled when you create a campaign.">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Default sender name">
            <Input
              value={form?.defaultSenderName ?? ''}
              onChange={set('defaultSenderName')}
              placeholder="Acme Newsletter"
            />
          </FormField>
          <FormField
            label="Default sender email"
            hint="Must use a domain verified with your provider."
          >
            <Input
              type="email"
              value={form?.defaultSenderEmail ?? ''}
              onChange={set('defaultSenderEmail')}
              placeholder="news@acme.example"
            />
          </FormField>
          <FormField label="Default reply-to" hint="Optional — where replies are delivered.">
            <Input
              type="email"
              value={form?.replyTo ?? ''}
              onChange={set('replyTo')}
              placeholder="support@acme.example"
            />
          </FormField>
        </div>
      </Card>

      {/* Budget */}
      <Card
        title="Budget & alerts"
        description="Free-tier usage costs $0 — set a budget if you ever add a paid provider."
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Monthly budget (USD)" hint="0 = free tier only.">
            <Input
              type="number"
              min={0}
              step="0.01"
              value={form?.monthlyBudgetUsd ?? ''}
              onChange={set('monthlyBudgetUsd')}
            />
          </FormField>
          <FormField
            label="Cost alert threshold (USD)"
            hint="Warn before estimated spend crosses this."
          >
            <Input
              type="number"
              min={0}
              step="0.01"
              value={form?.costAlertThresholdUsd ?? ''}
              onChange={set('costAlertThresholdUsd')}
            />
          </FormField>
        </div>
      </Card>

      <div className="flex items-center justify-end gap-3">
        {formError ? (
          <p role="alert" className="mr-auto text-sm text-red-600">
            {formError}
          </p>
        ) : null}
        <Button
          variant="secondary"
          onClick={() => (settings ? setForm(toForm(settings)) : undefined)}
          disabled={saving}
        >
          Reset
        </Button>
        <Button loading={saving} onClick={() => void save()}>
          Save settings
        </Button>
      </div>

      <ConfirmDialog
        open={action === 'emergency'}
        title={
          settings?.emergencyStop ? 'Release the emergency stop?' : 'Activate the emergency stop?'
        }
        message={
          settings?.emergencyStop
            ? 'Sending will be allowed again as soon as capacity and the sending window permit.'
            : 'Every send is blocked immediately, including active campaigns and cron processing. Nothing is deleted.'
        }
        confirmLabel={settings?.emergencyStop ? 'Release stop' : 'Activate stop'}
        danger={!settings?.emergencyStop}
        loading={busy}
        reasonLabel="Reason (required)"
        reasonPlaceholder="e.g. wrong audience selected in campaign X"
        onCancel={() => setAction(null)}
        onConfirm={(reason) => void runAction(reason)}
      />

      <ConfirmDialog
        open={action === 'pause'}
        title={settings?.globalPause ? 'Resume sending?' : 'Pause all sending?'}
        message={
          settings?.globalPause
            ? 'Queued campaigns continue from where they stopped.'
            : 'Queued campaigns hold in place until you lift the pause. Nothing is lost.'
        }
        confirmLabel={settings?.globalPause ? 'Resume' : 'Pause sending'}
        loading={busy}
        reasonLabel="Reason (required)"
        reasonPlaceholder="e.g. reviewing the December campaign"
        onCancel={() => setAction(null)}
        onConfirm={(reason) => void runAction(reason)}
      />
    </div>
  );
}
