import { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import { formatNumber } from '../lib/format';
import { clearHashQuery, getHashQuery } from '../lib/router';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Badge, HealthBadge } from '../components/Badge';
import { FormField } from '../components/FormField';
import { Input, Select } from '../components/Input';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Capacity, MicrosoftAggregate, MicrosoftVerification, Provider } from '../lib/types';

interface EditForm {
  enabled: boolean;
  priority: string;
  dailyLimit: string;
  monthlyLimit: string;
  rateLimitPerMinute: string;
  ms?: MicrosoftForm;
}

/** Client-side view of the Microsoft provider configuration. */
interface MicrosoftForm {
  transport: 'graph' | 'smtp';
  authMode: 'delegated' | 'app';
  accountType: '' | 'outlook_personal' | 'm365_personal' | 'm365_business';
  mailbox: string;
  tenantId: string;
  fromAddress: string;
}

const MICROSOFT_SLUG = 'microsoft';

const PROVIDER_BLURBS: Record<string, string> = {
  brevo: 'Brevo (Sendinblue) — free plan with a published daily limit on marketing sends.',
  resend: 'Resend — developer-focused API, free tier with a daily cap.',
  mailjet: 'Mailjet — free tier with a monthly send allowance.',
  smtp2go: 'SMTP2GO — SMTP-over-HTTPS API with a free allowance.',
  ses: 'Amazon SES — paid, optional; usage is billed by AWS at their rates.',
  microsoft:
    'Microsoft 365 — correspondence and business notifications only; never used for marketing newsletters.',
};

const ACCOUNT_TYPE_LABELS: Record<string, string> = {
  outlook_personal: 'Outlook.com (free / personal)',
  m365_personal: 'Microsoft 365 Personal',
  m365_business: 'Microsoft 365 Business / Exchange Online',
};

const CHECK_TONES: Record<string, 'green' | 'red' | 'amber' | 'gray'> = {
  pass: 'green',
  fail: 'red',
  manual: 'amber',
  skipped: 'gray',
};

/** Human-readable outcome of the OAuth callback redirect. */
function describeOAuthResult(result: string): { ok: boolean; title: string; detail: string } {
  if (result === 'connected') {
    return {
      ok: true,
      title: 'Microsoft account connected',
      detail:
        'Tokens are stored encrypted. Run the verification checklist before enabling the provider.',
    };
  }
  if (result.startsWith('error:')) {
    return {
      ok: false,
      title: 'Microsoft sign-in was cancelled or refused',
      detail: result.slice('error:'.length) || 'No reason was returned by Microsoft.',
    };
  }
  if (result.startsWith('auth:')) {
    return {
      ok: false,
      title: 'Microsoft rejected the connection',
      detail: `Token exchange failed (${result.slice('auth:'.length)}). Check MS_CLIENT_ID / MS_CLIENT_SECRET and the app registration redirect URI.`,
    };
  }
  const known: Record<string, string> = {
    state_invalid:
      'The sign-in window expired or was already used. Start the connection again from this page.',
    missing_code: 'Microsoft returned no authorization code. Start the connection again.',
    connect_failed: 'The authorization code could not be exchanged for tokens. Try again.',
    provider_not_found: 'The Microsoft provider row no longer exists.',
  };
  return {
    ok: false,
    title: 'Microsoft connection did not complete',
    detail: known[result] ?? `Unexpected callback result: ${result}`,
  };
}

function readMicrosoftForm(provider: Provider): MicrosoftForm {
  const config = provider.config as Record<string, unknown>;
  return {
    transport: config.transport === 'smtp' ? 'smtp' : 'graph',
    authMode: config.authMode === 'app' ? 'app' : 'delegated',
    accountType: (config.accountType as MicrosoftForm['accountType']) ?? '',
    mailbox: typeof config.mailbox === 'string' ? config.mailbox : '',
    tenantId: typeof config.tenantId === 'string' ? config.tenantId : '',
    fromAddress: typeof config.fromAddress === 'string' ? config.fromAddress : '',
  };
}

export default function ProvidersPage() {
  const toast = useToast();
  const [editing, setEditing] = useState<Provider | null>(null);
  const [form, setForm] = useState<EditForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [msAction, setMsAction] = useState<'connect' | 'verify' | 'disconnect' | null>(null);
  const [verification, setVerification] = useState<MicrosoftVerification | null>(null);

  const providers = useAsyncData<{ items: Provider[] }>(() => api.get('/providers'), []);
  const capacity = useAsyncData<Capacity>(() => api.get('/providers/capacity'), []);

  // The OAuth callback lands on `#/providers?microsoft=<result>`.
  useEffect(() => {
    const result = getHashQuery().get('microsoft');
    if (!result) return;
    const outcome = describeOAuthResult(result);
    if (outcome.ok) toast.success(outcome.title, outcome.detail);
    else toast.error(outcome.title, outcome.detail);
    clearHashQuery();
    providers.reload();
    capacity.reload();
  }, [toast, providers.reload, capacity.reload]);

  const items = providers.data?.items ?? [];
  const report = capacity.data;
  const microsoftCapacity =
    report?.providers.find((provider) => provider.slug === MICROSOFT_SLUG) ?? null;
  const microsoftAggregate: MicrosoftAggregate | null = report?.microsoftAggregate ?? null;

  const openEdit = (provider: Provider) => {
    setForm({
      enabled: provider.enabled,
      priority: String(provider.priority),
      dailyLimit: provider.dailyLimit === null ? '' : String(provider.dailyLimit),
      monthlyLimit: provider.monthlyLimit === null ? '' : String(provider.monthlyLimit),
      rateLimitPerMinute:
        provider.rateLimitPerMinute === null ? '' : String(provider.rateLimitPerMinute),
      ...(provider.slug === MICROSOFT_SLUG ? { ms: readMicrosoftForm(provider) } : {}),
    });
    const stored = (provider.config as Record<string, unknown>).microsoftVerification as
      MicrosoftVerification | undefined;
    setVerification(stored ?? null);
    setFormError(null);
    setEditing(provider);
  };

  const save = async () => {
    if (!editing || !form) return;
    setBusy(true);
    setFormError(null);
    try {
      const payload: Record<string, unknown> = {
        enabled: form.enabled,
        priority: Number.parseInt(form.priority, 10) || 0,
        dailyLimit: form.dailyLimit === '' ? null : Number.parseInt(form.dailyLimit, 10),
        monthlyLimit: form.monthlyLimit === '' ? null : Number.parseInt(form.monthlyLimit, 10),
        rateLimitPerMinute:
          form.rateLimitPerMinute === '' ? null : Number.parseInt(form.rateLimitPerMinute, 10),
      };
      if (editing.slug === MICROSOFT_SLUG && form.ms) {
        payload.config = {
          transport: form.ms.transport,
          authMode: form.ms.authMode,
          ...(form.ms.accountType ? { accountType: form.ms.accountType } : {}),
          ...(form.ms.mailbox.trim() ? { mailbox: form.ms.mailbox.trim() } : {}),
          ...(form.ms.tenantId.trim() ? { tenantId: form.ms.tenantId.trim() } : {}),
          ...(form.ms.fromAddress.trim() ? { fromAddress: form.ms.fromAddress.trim() } : {}),
        };
      }
      await api.patch(`/providers/${editing.id}`, payload);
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

  // --- Microsoft-specific actions -----------------------------------------

  const connectMicrosoft = async () => {
    if (!editing) return;
    setMsAction('connect');
    setFormError(null);
    try {
      // Save the current form first so verification sees the latest identity.
      await saveSilently();
      const result = await api.post<{ authorizeUrl: string }>(
        `/providers/${editing.id}/microsoft/connect`,
        {},
      );
      // Top-level redirect to Microsoft; the callback returns to this page.
      window.location.assign(result.authorizeUrl);
    } catch (err) {
      setFormError(errorMessage(err, 'Could not start the Microsoft connection.'));
      setMsAction(null);
    }
  };

  const verifyMicrosoft = async () => {
    if (!editing) return;
    setMsAction('verify');
    setFormError(null);
    try {
      await saveSilently();
      const result = await api.post<{ verification: MicrosoftVerification }>(
        `/providers/${editing.id}/verify`,
      );
      setVerification(result.verification);
      if (result.verification.passed) {
        toast.success(
          'Verification passed',
          'The provider can now be enabled. Re-run it periodically or after any configuration change.',
        );
      } else {
        toast.error(
          'Verification did not pass',
          'Resolve the failed checks below — enabling the provider stays blocked until it passes.',
        );
      }
      providers.reload();
      capacity.reload();
    } catch (err) {
      setFormError(errorMessage(err, 'Verification could not run.'));
    } finally {
      setMsAction(null);
    }
  };

  const disconnectMicrosoft = async () => {
    if (!editing) return;
    setMsAction('disconnect');
    setFormError(null);
    try {
      await api.post(`/providers/${editing.id}/microsoft/disconnect`);
      setVerification(null);
      toast.info(
        'Microsoft account disconnected',
        'Tokens were deleted and the previous verification was voided. Reconnect and verify before enabling again.',
      );
      providers.reload();
      capacity.reload();
    } catch (err) {
      setFormError(errorMessage(err, 'Could not disconnect the account.'));
    } finally {
      setMsAction(null);
    }
  };

  /** Saves without closing the modal (used before connect/verify). */
  const saveSilently = async () => {
    if (!editing || !form) return;
    const payload: Record<string, unknown> = {
      enabled: form.enabled,
      priority: Number.parseInt(form.priority, 10) || 0,
      dailyLimit: form.dailyLimit === '' ? null : Number.parseInt(form.dailyLimit, 10),
      monthlyLimit: form.monthlyLimit === '' ? null : Number.parseInt(form.monthlyLimit, 10),
      rateLimitPerMinute:
        form.rateLimitPerMinute === '' ? null : Number.parseInt(form.rateLimitPerMinute, 10),
    };
    if (editing.slug === MICROSOFT_SLUG && form.ms) {
      payload.config = {
        transport: form.ms.transport,
        authMode: form.ms.authMode,
        ...(form.ms.accountType ? { accountType: form.ms.accountType } : {}),
        ...(form.ms.mailbox.trim() ? { mailbox: form.ms.mailbox.trim() } : {}),
        ...(form.ms.tenantId.trim() ? { tenantId: form.ms.tenantId.trim() } : {}),
        ...(form.ms.fromAddress.trim() ? { fromAddress: form.ms.fromAddress.trim() } : {}),
      };
    }
    await api.patch(`/providers/${editing.id}`, payload);
    providers.reload();
  };

  const missingCredentials = items.filter((p) => p.enabled && !p.hasCredential);
  const isMicrosoftModal = editing?.slug === MICROSOFT_SLUG;
  const msForm = form?.ms;
  const oauthAccount = (editing?.config as Record<string, unknown> | undefined)?.oauth as
    { account?: string | null; connectedAt?: string } | undefined;
  const verified = Boolean(editing?.verifiedAt);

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

      {/* Microsoft aggregate — accounts are never rotated to bypass limits */}
      {microsoftAggregate ? (
        <Card
          title="Microsoft 365 aggregate"
          description="All Microsoft accounts share one ceiling. They are never rotated to get past a limit or an enforcement hold."
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Accounts</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-slate-900">
                {microsoftAggregate.providerCount}
              </p>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Shared ceiling
              </p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-slate-900">
                {microsoftAggregate.configuredCeiling === null
                  ? 'none configured'
                  : formatNumber(microsoftAggregate.configuredCeiling)}
              </p>
              <p className="text-xs text-slate-500">
                {microsoftAggregate.remaining === null
                  ? 'set a local daily limit to count capacity'
                  : `${formatNumber(microsoftAggregate.remaining)} remaining today`}
              </p>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Enforcement
              </p>
              {microsoftAggregate.holdActive ? (
                <Badge tone="red" className="mt-1" dot>
                  Hold: {microsoftAggregate.holdReason}
                </Badge>
              ) : (
                <Badge tone="green" className="mt-1" dot>
                  No active hold
                </Badge>
              )}
              {microsoftAggregate.holdActive && microsoftAggregate.holdUntil ? (
                <p className="mt-1 text-xs text-slate-500">
                  until {new Date(microsoftAggregate.holdUntil).toLocaleString()}
                </p>
              ) : null}
            </div>
          </div>
        </Card>
      ) : null}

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
              {items.map((provider) => {
                const isMicrosoft = provider.slug === MICROSOFT_SLUG;
                const refLimits = isMicrosoft
                  ? (report?.providers.find((row) => row.id === provider.id)?.referenceLimits ??
                    null)
                  : null;
                const onHold =
                  provider.throttleUntil !== null &&
                  Date.parse(provider.throttleUntil) > Date.now();
                return (
                  <tr key={provider.id} className="transition hover:bg-slate-50">
                    <Td>
                      <span className="font-medium text-slate-900">{provider.name}</span>
                      <span className="mt-0.5 block max-w-sm text-xs text-slate-500">
                        {PROVIDER_BLURBS[provider.slug] ?? provider.slug}
                      </span>
                      <span className="mt-1 flex flex-wrap gap-1">
                        {!provider.hasCredential ? <Badge tone="amber">No credential</Badge> : null}
                        {isMicrosoft ? (
                          <>
                            <Badge tone={verified ? 'green' : 'amber'} icon="shield">
                              {verified ? 'Verified' : 'Not verified'}
                            </Badge>
                            {onHold ? (
                              <Badge tone="red" dot title={provider.throttleReason ?? undefined}>
                                {provider.throttleReason === 'policy_blocked'
                                  ? 'Policy hold'
                                  : provider.throttleReason === 'quota_exceeded'
                                    ? 'Quota hold'
                                    : 'Throttled'}
                              </Badge>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                      {isMicrosoft && refLimits ? (
                        <span className="mt-1 block max-w-sm text-xs text-slate-500">
                          Documented reference:{' '}
                          {refLimits.dailyRecipients === null
                            ? 'no published daily figure'
                            : `${formatNumber(refLimits.dailyRecipients)} recipients/day`}{' '}
                          for {refLimits.label} — reference only, not capacity.
                        </span>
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
                      {provider.remainingToday === null
                        ? '—'
                        : formatNumber(provider.remainingToday)}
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
                );
              })}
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

          {/* --- Microsoft 365 ------------------------------------------- */}
          {isMicrosoftModal && msForm ? (
            <div className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <div>
                <h4 className="text-sm font-semibold text-slate-900">Microsoft 365 connection</h4>
                <p className="mt-1 text-xs leading-relaxed text-slate-600">
                  Use Microsoft 365 for authorized correspondence and business notifications only.
                  Marketing newsletters are never routed through this provider, and Microsoft
                  accounts are never rotated to get past a limit or an enforcement hold.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <FormField label="Transport" hint="Graph API (OAuth) or Microsoft 365 SMTP AUTH.">
                  <Select
                    value={msForm.transport}
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? {
                              ...prev,
                              ms: {
                                ...prev.ms,
                                transport: event.target.value as MicrosoftForm['transport'],
                              },
                            }
                          : prev,
                      )
                    }
                  >
                    <option value="graph">Microsoft Graph API</option>
                    <option value="smtp">SMTP AUTH (smtp.office365.com)</option>
                  </Select>
                </FormField>
                <FormField
                  label="Account type"
                  hint="The three account types have different limits and are not interchangeable."
                >
                  <Select
                    value={msForm.accountType}
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? {
                              ...prev,
                              ms: {
                                ...prev.ms,
                                accountType: event.target.value as MicrosoftForm['accountType'],
                              },
                            }
                          : prev,
                      )
                    }
                  >
                    <option value="">Select account type…</option>
                    <option value="outlook_personal">Outlook.com (free / personal)</option>
                    <option value="m365_personal">Microsoft 365 Personal</option>
                    <option value="m365_business">Microsoft 365 Business / Exchange Online</option>
                  </Select>
                </FormField>
                <FormField
                  label="Authentication"
                  hint="App-only is for work/school tenants with admin consent."
                >
                  <Select
                    value={msForm.authMode}
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? {
                              ...prev,
                              ms: {
                                ...prev.ms,
                                authMode: event.target.value as MicrosoftForm['authMode'],
                              },
                            }
                          : prev,
                      )
                    }
                  >
                    <option value="delegated">Delegated (Connect Microsoft account)</option>
                    <option value="app">App-only (client credentials)</option>
                  </Select>
                </FormField>
                <FormField
                  label="Mailbox"
                  hint={
                    msForm.transport === 'graph' ? 'Required for the Graph transport.' : 'Optional.'
                  }
                >
                  <Input
                    type="email"
                    value={msForm.mailbox}
                    placeholder="ops@contoso.onmicrosoft.com"
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? { ...prev, ms: { ...prev.ms, mailbox: event.target.value } }
                          : prev,
                      )
                    }
                  />
                </FormField>
                <FormField
                  label="From address"
                  hint="Must be owned by the mailbox; required for SMTP AUTH."
                >
                  <Input
                    type="email"
                    value={msForm.fromAddress}
                    placeholder="ops@contoso.onmicrosoft.com"
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? { ...prev, ms: { ...prev.ms, fromAddress: event.target.value } }
                          : prev,
                      )
                    }
                  />
                </FormField>
                <FormField label="Tenant ID" hint="Optional — defaults per account type.">
                  <Input
                    value={msForm.tenantId}
                    placeholder="00000000-0000-0000-0000-000000000000"
                    onChange={(event) =>
                      setForm((prev) =>
                        prev?.ms
                          ? { ...prev, ms: { ...prev.ms, tenantId: event.target.value } }
                          : prev,
                      )
                    }
                  />
                </FormField>
              </div>

              {/* Connection status + actions */}
              <div className="rounded-lg border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-slate-900">Account connection</p>
                    <p className="text-xs text-slate-500">
                      {oauthAccount?.account
                        ? `Connected as ${oauthAccount.account}`
                        : 'No Microsoft account connected yet.'}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={msAction === 'connect'}
                      disabled={msAction !== null}
                      onClick={() => void connectMicrosoft()}
                    >
                      {oauthAccount?.account ? 'Reconnect' : 'Connect Microsoft account'}
                    </Button>
                    {oauthAccount?.account ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={msAction === 'disconnect'}
                        disabled={msAction !== null}
                        onClick={() => void disconnectMicrosoft()}
                      >
                        Disconnect
                      </Button>
                    ) : null}
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      Pre-activation verification
                    </p>
                    <p className="text-xs text-slate-500">
                      {verified
                        ? `Last passed ${new Date(editing?.verifiedAt ?? '').toLocaleString()}`
                        : 'Required before this provider can be enabled.'}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={msAction === 'verify'}
                    disabled={msAction !== null}
                    onClick={() => void verifyMicrosoft()}
                  >
                    Run verification
                  </Button>
                </div>

                {verification ? (
                  <div className="mt-3 space-y-2">
                    <p className="text-xs text-slate-500">
                      {verification.detectedAccountType
                        ? `Detected account type: ${ACCOUNT_TYPE_LABELS[verification.detectedAccountType] ?? verification.detectedAccountType}`
                        : 'Account type was not detected.'}
                      {verification.accountHint ? ` · ${verification.accountHint}` : ''}
                    </p>
                    <ul className="space-y-2">
                      {verification.checks.map((check) => (
                        <li key={check.id} className="flex gap-2 text-xs">
                          <Badge tone={CHECK_TONES[check.status] ?? 'gray'} className="mt-0.5">
                            {check.status}
                          </Badge>
                          <span className="text-slate-600">
                            <span className="font-medium text-slate-800">{check.label}:</span>{' '}
                            {check.detail}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>

              {/* Reference limits — context, never capacity */}
              {microsoftCapacity?.referenceLimits ? (
                <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-900">
                  <p className="font-semibold">
                    Documented reference limits — {microsoftCapacity.referenceLimits.label}
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    <li>
                      Daily recipients:{' '}
                      {microsoftCapacity.referenceLimits.dailyRecipients === null
                        ? 'Microsoft publishes no figure for this account type'
                        : formatNumber(microsoftCapacity.referenceLimits.dailyRecipients)}
                    </li>
                    {microsoftCapacity.referenceLimits.recipientsPerMessage !== null ? (
                      <li>
                        Recipients per message:{' '}
                        {formatNumber(microsoftCapacity.referenceLimits.recipientsPerMessage)}
                      </li>
                    ) : null}
                    {microsoftCapacity.referenceLimits.messagesPerMinute !== null ? (
                      <li>
                        Messages per minute:{' '}
                        {formatNumber(microsoftCapacity.referenceLimits.messagesPerMinute)}
                      </li>
                    ) : null}
                    {microsoftCapacity.referenceLimits.nonRelationshipDailyRecipients !== null ? (
                      <li>
                        Non-relationship recipients per day:{' '}
                        {formatNumber(
                          microsoftCapacity.referenceLimits.nonRelationshipDailyRecipients,
                        )}
                      </li>
                    ) : null}
                  </ul>
                  <p className="mt-1.5">
                    These figures are reference limits, not available capacity. Set a local daily
                    limit above to make this provider count towards verified capacity, and never
                    read them as permission for bulk marketing.
                  </p>
                </div>
              ) : null}

              {microsoftCapacity?.throttleUntil &&
              Date.parse(microsoftCapacity.throttleUntil) > Date.now() ? (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-700"
                >
                  <p className="font-semibold">
                    Active Microsoft hold: {microsoftCapacity.throttleReason ?? 'provider limit'}
                  </p>
                  <p>
                    Until {new Date(microsoftCapacity.throttleUntil).toLocaleString()}. All
                    Microsoft sending is paused while an enforcement hold is active — do not rotate
                    accounts to work around it.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </form>
      </Modal>
    </div>
  );
}
