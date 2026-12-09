import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import { formatNumber } from '../lib/format';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Badge, HealthBadge } from '../components/Badge';
import { FormField } from '../components/FormField';
import { Input } from '../components/Input';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Capacity, Provider } from '../lib/types';

interface EditForm {
  enabled: boolean;
  priority: string;
  dailyLimit: string;
  monthlyLimit: string;
  rateLimitPerMinute: string;
}

const PROVIDER_BLURBS: Record<string, string> = {
  brevo: 'Brevo (Sendinblue) — free plan with a published daily limit on marketing sends.',
  resend: 'Resend — developer-focused API, free tier with a daily cap.',
  mailjet: 'Mailjet — free tier with a monthly send allowance.',
  smtp2go: 'SMTP2GO — SMTP-over-HTTPS API with a free allowance.',
  ses: 'Amazon SES — paid, optional; usage is billed by AWS at their rates.',
};

export default function ProvidersPage() {
  const toast = useToast();
  const [editing, setEditing] = useState<Provider | null>(null);
  const [form, setForm] = useState<EditForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);

  const providers = useAsyncData<{ items: Provider[] }>(() => api.get('/providers'), []);
  const capacity = useAsyncData<Capacity>(() => api.get('/providers/capacity'), []);

  const items = providers.data?.items ?? [];
  const report = capacity.data;

  const openEdit = (provider: Provider) => {
    setForm({
      enabled: provider.enabled,
      priority: String(provider.priority),
      dailyLimit: provider.dailyLimit === null ? '' : String(provider.dailyLimit),
      monthlyLimit: provider.monthlyLimit === null ? '' : String(provider.monthlyLimit),
      rateLimitPerMinute:
        provider.rateLimitPerMinute === null ? '' : String(provider.rateLimitPerMinute),
    });
    setFormError(null);
    setEditing(provider);
  };

  const save = async () => {
    if (!editing || !form) return;
    setBusy(true);
    setFormError(null);
    try {
      await api.patch(`/providers/${editing.id}`, {
        enabled: form.enabled,
        priority: Number.parseInt(form.priority, 10) || 0,
        dailyLimit: form.dailyLimit === '' ? null : Number.parseInt(form.dailyLimit, 10),
        monthlyLimit: form.monthlyLimit === '' ? null : Number.parseInt(form.monthlyLimit, 10),
        rateLimitPerMinute:
          form.rateLimitPerMinute === '' ? null : Number.parseInt(form.rateLimitPerMinute, 10),
      });
      toast.success('Provider updated', `${editing.name} configuration saved.`);
      setEditing(null);
      providers.reload();
      capacity.reload();
    } catch (err) {
      setFormError(errorMessage(err, 'Could not save the provider.'));
    } finally {
      setBusy(false);
    }
  };

  const runHealthCheck = async (provider: Provider) => {
    setCheckingId(provider.id);
    try {
      const result = await api.post<{ healthStatus: string; detail: string }>(
        `/providers/${provider.id}/health`,
      );
      if (result.healthStatus === 'healthy') {
        toast.success(`${provider.name} is healthy`, result.detail);
      } else if (result.healthStatus === 'disabled') {
        toast.info(`${provider.name} is not configured`, result.detail);
      } else {
        toast.error(`${provider.name} check failed`, result.detail);
      }
      providers.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Health check failed.'));
    } finally {
      setCheckingId(null);
    }
  };

  const missingCredentials = items.filter((p) => p.enabled && !p.hasCredential);

  return (
    <div className="space-y-5">
      {/* Capacity summary */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Daily target</p>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">
            {formatNumber(report?.targetDailyLimit)}
          </p>
          <p className="mt-1 text-xs text-slate-500">emails per day</p>
        </Card>
        <Card>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
            Verified capacity
          </p>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-emerald-600">
            {report ? formatNumber(report.verifiedCapacity) : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-500">sum of configured provider limits</p>
        </Card>
        <Card>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Shortfall</p>
          <p
            className={`mt-2 text-2xl font-semibold tabular-nums ${
              (report?.shortfall ?? 0) > 0 ? 'text-amber-600' : 'text-slate-900'
            }`}
          >
            {report ? formatNumber(report.shortfall) : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {(report?.shortfall ?? 0) > 0
              ? 'target above what providers can verify'
              : 'target fully covered'}
          </p>
        </Card>
        <Card>
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Used today</p>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">
            {report ? formatNumber(report.usedToday) : '—'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            remaining {report ? formatNumber(report.remainingToday) : '—'}
          </p>
        </Card>
      </div>

      {report && report.notes.length > 0 ? (
        <Card title="Capacity notes" description="Why verified capacity is what it is.">
          <ul className="space-y-1.5 text-sm text-slate-600">
            {report.notes.map((note) => (
              <li key={note} className="flex gap-2">
                <Icon name="info" className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                <span>{note}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {missingCredentials.length > 0 ? (
        <div
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <p className="font-semibold">
            {missingCredentials.length} enabled provider
            {missingCredentials.length > 1 ? 's have' : ' has'} no API credential configured.
          </p>
          <p className="mt-0.5">
            Add the Worker secret (e.g.{' '}
            <code className="rounded bg-amber-100 px-1">
              {missingCredentials[0]?.secretRef || 'PROVIDER_API_KEY'}
            </code>{' '}
            ) with <code className="rounded bg-amber-100 px-1">wrangler secret put</code> — the
            platform never accepts credentials through the dashboard.
          </p>
        </div>
      ) : null}

      {/* Provider table */}
      <Card padding="none" title="Providers" description="Routing order, quotas and health.">
        {providers.loading && !providers.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={4} />
          </div>
        ) : providers.error && !providers.data ? (
          <EmptyState
            icon="alert"
            title="Could not load providers"
            description={
              providers.error instanceof Error ? providers.error.message : 'Unexpected error.'
            }
            action={<Button onClick={providers.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="server"
            title="No providers yet"
            description="Providers are seeded by the database migrations. Re-run migrations if this list is empty."
          />
        ) : (
          <Table caption="Email providers">
            <THead>
              <Th>Provider</Th>
              <Th>Status</Th>
              <Th>Health</Th>
              <Th align="right">Priority</Th>
              <Th align="right">Daily limit</Th>
              <Th align="right">Sent today</Th>
              <Th align="right">Remaining</Th>
              <Th align="right">Sent this month</Th>
              <Th align="right">Actions</Th>
            </THead>
            <TBody>
              {items.map((provider) => (
                <tr key={provider.id} className="transition hover:bg-slate-50">
                  <Td>
                    <span className="font-medium text-slate-900">{provider.name}</span>
                    <span className="mt-0.5 block max-w-sm text-xs text-slate-500">
                      {PROVIDER_BLURBS[provider.slug] ?? provider.slug}
                    </span>
                    {!provider.hasCredential ? (
                      <Badge tone="amber" className="mt-1">
                        No credential
                      </Badge>
                    ) : null}
                  </Td>
                  <Td>
                    <Badge tone={provider.enabled ? 'green' : 'gray'} dot>
                      {provider.enabled ? 'Enabled' : 'Disabled'}
                    </Badge>
                  </Td>
                  <Td>
                    <HealthBadge status={provider.healthStatus} />
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {provider.priority}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {provider.dailyLimit === null ? (
                      <span className="text-amber-600" title="No local limit configured">
                        not set
                      </span>
                    ) : (
                      formatNumber(provider.dailyLimit)
                    )}
                  </Td>
                  <Td align="right" className="font-medium tabular-nums text-slate-900">
                    {formatNumber(provider.sentToday)}
                  </Td>
                  <Td align="right" className="tabular-nums text-slate-600">
                    {provider.remainingToday === null ? '—' : formatNumber(provider.remainingToday)}
                  </Td>
                  <Td align="right" className="tabular-nums text-slate-600">
                    {formatNumber(provider.sentThisMonth)}
                  </Td>
                  <Td align="right">
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => void runHealthCheck(provider)}
                        disabled={checkingId === provider.id}
                        aria-label={`Run health check for ${provider.name}`}
                        title="Run health check"
                        className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600 disabled:opacity-50"
                      >
                        <Icon
                          name="refresh"
                          className={`h-4 w-4 ${checkingId === provider.id ? 'animate-spin' : ''}`}
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEdit(provider)}
                        aria-label={`Configure ${provider.name}`}
                        title="Configure provider"
                        className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                      >
                        <Icon name="edit" className="h-4 w-4" />
                      </button>
                    </div>
                  </Td>
                </tr>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      {/* Edit modal */}
      <Modal
        open={editing !== null}
        title={`Configure ${editing?.name ?? ''}`}
        description="Local safety limits. Provider-published quotas are always respected on top of these."
        onClose={() => setEditing(null)}
        size="md"
        closeOnBackdrop={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditing(null)} disabled={busy}>
              Cancel
            </Button>
            <Button loading={busy} onClick={() => void save()}>
              Save changes
            </Button>
          </>
        }
      >
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
            >
              {formError}
            </div>
          ) : null}

          <label className="flex items-center gap-3 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={form?.enabled ?? false}
              onChange={(event) =>
                setForm((prev) => (prev ? { ...prev, enabled: event.target.checked } : prev))
              }
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            Enabled — participate in sending
          </label>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label="Priority" hint="Lower number = used first.">
              <Input
                type="number"
                min={0}
                max={1000}
                value={form?.priority ?? ''}
                onChange={(event) =>
                  setForm((prev) => (prev ? { ...prev, priority: event.target.value } : prev))
                }
              />
            </FormField>
            <FormField
              label="Local daily limit"
              hint="Leave empty to exclude this provider from verified capacity."
            >
              <Input
                type="number"
                min={0}
                value={form?.dailyLimit ?? ''}
                placeholder="300"
                onChange={(event) =>
                  setForm((prev) => (prev ? { ...prev, dailyLimit: event.target.value } : prev))
                }
              />
            </FormField>
            <FormField label="Monthly limit" hint="Optional — empty = no monthly cap configured.">
              <Input
                type="number"
                min={0}
                value={form?.monthlyLimit ?? ''}
                onChange={(event) =>
                  setForm((prev) => (prev ? { ...prev, monthlyLimit: event.target.value } : prev))
                }
              />
            </FormField>
            <FormField label="Rate limit (requests/minute)" hint="Empty = no per-minute throttle.">
              <Input
                type="number"
                min={1}
                value={form?.rateLimitPerMinute ?? ''}
                onChange={(event) =>
                  setForm((prev) =>
                    prev ? { ...prev, rateLimitPerMinute: event.target.value } : prev,
                  )
                }
              />
            </FormField>
          </div>
        </form>
      </Modal>
    </div>
  );
}
