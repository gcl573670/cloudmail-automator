import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData, useInterval } from '../lib/hooks';
import {
  formatDateTime,
  formatNumber,
  formatRelative,
  fromDateTimeLocal,
  toDateTimeLocal,
} from '../lib/format';
import { navigate } from '../lib/router';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Badge, CampaignStatusBadge } from '../components/Badge';
import { FormField } from '../components/FormField';
import { Input, Select } from '../components/Input';
import { ProgressBar } from '../components/ProgressBar';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock, Skeleton } from '../components/Spinner';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Campaign, Paginated } from '../lib/types';

interface Eligibility {
  totalContacts: number;
  eligible: number;
  unsubscribed: number;
  suppressed: number;
  pending: number;
}

interface DetailResult {
  campaign: Campaign;
  eligibility: Eligibility | null;
}

interface RecipientRow {
  id: string;
  email: string;
  status: string;
  skipReason: string | null;
  attempt: number;
  maxAttempts: number;
  providerMessageId: string | null;
  sentAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

const RECIPIENT_FILTERS = ['', 'pending', 'sending', 'sent', 'failed', 'skipped'] as const;

const RECIPIENT_TONES: Record<string, 'green' | 'amber' | 'red' | 'slate' | 'blue'> = {
  sent: 'green',
  pending: 'slate',
  sending: 'blue',
  failed: 'red',
  skipped: 'amber',
};

export default function CampaignDetailPage({ campaignId }: { campaignId: string }) {
  const toast = useToast();
  const [action, setAction] = useState<
    'activate' | 'cancel' | 'delete' | 'schedule' | 'test' | 'preview' | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [scheduledAt, setScheduledAt] = useState('');
  const [testEmail, setTestEmail] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ subject: string; html: string; text: string } | null>(
    null,
  );
  const [recipPage, setRecipPage] = useState(1);
  const [recipFilter, setRecipFilter] = useState('');

  const detail = useAsyncData<DetailResult>(
    () => api.get(`/campaigns/${campaignId}`),
    [campaignId],
  );
  const recipients = useAsyncData<Paginated<RecipientRow>>(
    () =>
      api.get(`/campaigns/${campaignId}/recipients`, {
        query: { page: recipPage, pageSize: 25, status: recipFilter },
      }),
    [campaignId, recipPage, recipFilter],
  );

  const campaign = detail.data?.campaign;
  const eligibility = detail.data?.eligibility ?? null;
  const status = campaign?.status;

  // Live progress while the queue drains.
  const live = status === 'queued' || status === 'processing';
  useInterval(
    () => {
      detail.reload();
      recipients.reload();
    },
    live ? 5000 : null,
  );

  const run = async (
    label: string,
    request: () => Promise<unknown>,
    successMessage?: string,
  ): Promise<boolean> => {
    setBusy(true);
    setFormError(null);
    try {
      await request();
      toast.success(successMessage ?? label);
      setAction(null);
      detail.reload();
      recipients.reload();
      return true;
    } catch (err) {
      const message = errorMessage(err, `${label} failed.`);
      setFormError(message);
      if (action === null) toast.error(message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    if (!testEmail.trim()) {
      setFormError('Enter the address that should receive the test email.');
      return;
    }
    setBusy(true);
    setFormError(null);
    setTestResult(null);
    try {
      const result = await api.post<{ sent: boolean; provider: string }>(
        `/campaigns/${campaignId}/test`,
        { to: testEmail.trim() },
      );
      setTestResult(`Test email accepted by ${result.provider}.`);
      toast.success('Test email sent', `Delivered to ${testEmail.trim()} via ${result.provider}.`);
    } catch (err) {
      setFormError(errorMessage(err, 'The test send failed.'));
    } finally {
      setBusy(false);
    }
  };

  const openPreview = async () => {
    setBusy(true);
    setFormError(null);
    try {
      const result = await api.post<{ subject: string; html: string; text: string }>(
        `/campaigns/${campaignId}/preview`,
        {},
      );
      setPreview(result);
      setAction('preview');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not render the preview.'));
    } finally {
      setBusy(false);
    }
  };

  if (detail.loading && !campaign) {
    return (
      <Card>
        <LoadingBlock label="Loading campaign…" />
      </Card>
    );
  }

  if (detail.error && !campaign) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white">
        <EmptyState
          icon="alert"
          title="Could not open this campaign"
          description={detail.error instanceof Error ? detail.error.message : 'Unexpected error.'}
          action={<Button onClick={() => navigate('/campaigns')}>Back to campaigns</Button>}
        />
      </div>
    );
  }

  if (!campaign) return null;

  const canEdit = status === 'draft' || status === 'scheduled';
  const canActivate = status === 'draft' || status === 'scheduled' || status === 'paused';
  const canPause = status === 'queued' || status === 'processing';
  const canResume = status === 'paused';
  const canCancel = !['completed', 'cancelled'].includes(status ?? '');
  const canDelete = ['draft', 'cancelled', 'failed'].includes(status ?? '');

  return (
    <div className="space-y-5">
      {/* Header */}
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-slate-900">{campaign.name}</h1>
              <CampaignStatusBadge status={campaign.status} />
            </div>
            <p className="mt-1 text-sm text-slate-600">
              Subject: <span className="font-medium">{campaign.subject}</span>
            </p>
            <p className="mt-0.5 text-xs text-slate-500">
              From {campaign.senderName} &lt;{campaign.senderEmail}&gt;
              {campaign.replyTo ? ` · replies to ${campaign.replyTo}` : ''} · template{' '}
              {campaign.templateName ?? '—'} · lists{' '}
              {campaign.lists.map((l) => l.name).join(', ') || '—'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              icon={<Icon name="eye" className="h-4 w-4" />}
              onClick={() => void openPreview()}
              loading={busy}
            >
              Preview
            </Button>
            <Button
              variant="secondary"
              icon={<Icon name="mail" className="h-4 w-4" />}
              onClick={() => {
                setTestResult(null);
                setFormError(null);
                setAction('test');
              }}
            >
              Send test
            </Button>
            {canEdit ? (
              <Button
                variant="secondary"
                icon={<Icon name="calendar" className="h-4 w-4" />}
                onClick={() => {
                  setFormError(null);
                  setScheduledAt(toDateTimeLocal(campaign.scheduledAt));
                  setAction('schedule');
                }}
              >
                {campaign.scheduledAt ? 'Reschedule' : 'Schedule'}
              </Button>
            ) : null}
            {canResume ? (
              <Button
                variant="success"
                icon={<Icon name="play" className="h-4 w-4" />}
                loading={busy}
                onClick={() =>
                  void run(
                    'Resume',
                    () => api.post(`/campaigns/${campaignId}/resume`),
                    'Campaign resumed',
                  )
                }
              >
                Resume
              </Button>
            ) : null}
            {canPause ? (
              <Button
                variant="warning"
                icon={<Icon name="pause" className="h-4 w-4" />}
                loading={busy}
                onClick={() =>
                  void run(
                    'Pause',
                    () => api.post(`/campaigns/${campaignId}/pause`),
                    'Campaign paused',
                  )
                }
              >
                Pause
              </Button>
            ) : null}
            {canActivate ? (
              <Button
                icon={<Icon name="play" className="h-4 w-4" />}
                onClick={() => {
                  setFormError(null);
                  setAction('activate');
                }}
              >
                {status === 'paused' ? 'Activate again' : 'Activate'}
              </Button>
            ) : null}
            {canCancel ? (
              <Button
                variant="danger"
                onClick={() => {
                  setFormError(null);
                  setAction('cancel');
                }}
              >
                Cancel
              </Button>
            ) : null}
            {canDelete ? (
              <Button
                variant="ghost"
                onClick={() => {
                  setFormError(null);
                  setAction('delete');
                }}
              >
                Delete
              </Button>
            ) : null}
          </div>
        </div>

        {/* Progress */}
        <div className="mt-5">
          <ProgressBar
            value={campaign.progress.percent}
            label={`${formatNumber(campaign.progress.processed)} of ${formatNumber(
              campaign.progress.total,
            )} recipients processed`}
            showValue
            tone={status === 'completed' ? 'green' : status === 'failed' ? 'red' : 'blue'}
          />
        </div>

        {/* Stat strip */}
        <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { label: 'Sent', value: campaign.sentCount, tone: 'text-emerald-600' },
            { label: 'Failed', value: campaign.failedCount, tone: 'text-red-600' },
            { label: 'Skipped', value: campaign.skippedCount, tone: 'text-amber-600' },
            { label: 'Total', value: campaign.totalRecipients, tone: 'text-slate-900' },
          ].map((item) => (
            <div
              key={item.label}
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"
            >
              <dt className="text-xs uppercase tracking-wide text-slate-500">{item.label}</dt>
              <dd className={`mt-0.5 text-xl font-semibold tabular-nums ${item.tone}`}>
                {formatNumber(item.value)}
              </dd>
            </div>
          ))}
        </dl>

        {eligibility ? (
          <p className="mt-4 text-xs text-slate-500">
            {formatNumber(eligibility.eligible)} eligible · {formatNumber(eligibility.suppressed)}{' '}
            suppressed · {formatNumber(eligibility.unsubscribed)} unsubscribed ·{' '}
            {formatNumber(eligibility.pending)} not yet subscribed (from{' '}
            {formatNumber(eligibility.totalContacts)} contacts in the selected lists)
          </p>
        ) : null}

        {campaign.scheduledAt ? (
          <p className="mt-2 text-xs text-slate-500">
            Scheduled for {formatDateTime(campaign.scheduledAt)} (
            {formatRelative(campaign.scheduledAt)})
          </p>
        ) : null}
        {campaign.errorMessage ? (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {campaign.errorMessage}
          </p>
        ) : null}
        {campaign.cancelReason ? (
          <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">
            Cancelled: {campaign.cancelReason}
          </p>
        ) : null}
      </Card>

      {/* Recipients */}
      <Card
        padding="none"
        title="Recipients"
        description="Every address this campaign targets and what happened to it."
        actions={
          <Select
            value={recipFilter}
            onChange={(event) => {
              setRecipFilter(event.target.value);
              setRecipPage(1);
            }}
            aria-label="Filter recipients by status"
            className="w-40"
          >
            {RECIPIENT_FILTERS.map((value) => (
              <option key={value || 'all'} value={value}>
                {value ? value.charAt(0).toUpperCase() + value.slice(1) : 'All statuses'}
              </option>
            ))}
          </Select>
        }
      >
        {recipients.loading && !recipients.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={5} />
          </div>
        ) : (recipients.data?.items.length ?? 0) === 0 ? (
          <EmptyState
            icon="users"
            title={recipFilter ? 'No recipients with this status' : 'No recipients yet'}
            description={
              recipFilter
                ? 'Try a different status filter.'
                : 'Activate the campaign to build the recipient queue.'
            }
          />
        ) : (
          <>
            <Table caption="Campaign recipients">
              <THead>
                <Th>Email</Th>
                <Th>Status</Th>
                <Th align="right">Attempts</Th>
                <Th>Sent at</Th>
                <Th>Details</Th>
                <Th>Updated</Th>
              </THead>
              <TBody>
                {(recipients.data?.items ?? []).map((row) => (
                  <tr key={row.id} className="transition hover:bg-slate-50">
                    <Td className="font-medium text-slate-900">{row.email}</Td>
                    <Td>
                      <Badge tone={RECIPIENT_TONES[row.status] ?? 'slate'} dot>
                        {row.status}
                      </Badge>
                    </Td>
                    <Td align="right" className="tabular-nums text-slate-600">
                      {row.attempt}/{row.maxAttempts}
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {row.sentAt ? formatDateTime(row.sentAt) : '—'}
                    </Td>
                    <Td className="max-w-xs text-xs text-slate-500">
                      {row.skipReason ?? row.lastError ?? row.providerMessageId ?? '—'}
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {formatRelative(row.updatedAt)}
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
            <Pagination
              page={recipPage}
              pageSize={25}
              total={recipients.data?.total ?? 0}
              onPageChange={setRecipPage}
            />
          </>
        )}
      </Card>

      {/* Schedule modal */}
      <Modal
        open={action === 'schedule'}
        title="Schedule campaign"
        description="The dispatch cron promotes it automatically at the chosen time."
        onClose={() => setAction(null)}
        size="sm"
        closeOnBackdrop={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAction(null)} disabled={busy}>
              Cancel
            </Button>
            <Button
              loading={busy}
              onClick={() => {
                const iso = scheduledAt ? fromDateTimeLocal(scheduledAt) : null;
                if (!iso) {
                  setFormError('Pick a date and time.');
                  return;
                }
                void run(
                  'Schedule',
                  () => api.post(`/campaigns/${campaignId}/schedule`, { scheduledAt: iso }),
                  'Campaign scheduled',
                );
              }}
            >
              Save schedule
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
            >
              {formError}
            </div>
          ) : null}
          <FormField label="Send at" required hint="Must be in the future.">
            <Input
              type="datetime-local"
              value={scheduledAt}
              onChange={(event) => setScheduledAt(event.target.value)}
            />
          </FormField>
        </div>
      </Modal>

      {/* Test send modal */}
      <Modal
        open={action === 'test'}
        title="Send a test email"
        description="One ad-hoc message — it does not count towards campaign or quota totals."
        onClose={() => setAction(null)}
        size="sm"
        closeOnBackdrop={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAction(null)} disabled={busy}>
              Close
            </Button>
            <Button loading={busy} onClick={() => void sendTest()}>
              Send test
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
            >
              {formError}
            </div>
          ) : null}
          {testResult ? (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
              {testResult}
            </div>
          ) : null}
          <FormField label="Send to" required>
            <Input
              type="email"
              value={testEmail}
              onChange={(event) => setTestEmail(event.target.value)}
              placeholder="you@example.com"
              autoFocus
            />
          </FormField>
        </div>
      </Modal>

      {/* Preview modal */}
      <Modal
        open={action === 'preview'}
        title={preview ? `Preview: ${preview.subject}` : 'Preview'}
        description="Rendered with sample data and an unsubscribe footer, exactly as recipients would see it."
        onClose={() => {
          setAction(null);
          setPreview(null);
        }}
        size="full"
        footer={
          <Button
            variant="secondary"
            onClick={() => {
              setAction(null);
              setPreview(null);
            }}
          >
            Close
          </Button>
        }
      >
        {preview ? (
          <iframe
            title="Email preview"
            srcDoc={preview.html}
            sandbox=""
            className="h-[65vh] w-full rounded-lg border border-slate-200 bg-white"
          />
        ) : (
          <LoadingBlock label="Rendering…" />
        )}
      </Modal>

      {/* Activate confirm */}
      <ConfirmDialog
        open={action === 'activate'}
        title="Activate this campaign?"
        message={
          <div className="space-y-2">
            <p>
              The recipient queue is built now: every suppressed or unsubscribed address is skipped,
              and eligible recipients start sending on the next cron tick.
            </p>
            <p>
              <strong>{formatNumber(eligibility?.eligible ?? 0)}</strong> of{' '}
              <strong>{formatNumber(eligibility?.totalContacts ?? 0)}</strong> contacts are
              eligible.
            </p>
          </div>
        }
        confirmLabel="Activate campaign"
        loading={busy}
        onCancel={() => setAction(null)}
        onConfirm={() =>
          void run(
            'Activate',
            () => api.post(`/campaigns/${campaignId}/activate`),
            'Campaign activated',
          )
        }
      />

      {/* Cancel confirm (reason required) */}
      <ConfirmDialog
        open={action === 'cancel'}
        title="Cancel this campaign?"
        message="Queued recipients are skipped immediately. Sent emails cannot be recalled."
        confirmLabel="Cancel campaign"
        danger
        loading={busy}
        reasonLabel="Reason (required)"
        reasonPlaceholder="e.g. wrong template selected"
        onCancel={() => setAction(null)}
        onConfirm={(reason) => {
          if (!reason.trim()) {
            toast.error('A reason is required.', 'It is stored in the campaign and audit log.');
            return;
          }
          void run(
            'Cancel',
            () => api.post(`/campaigns/${campaignId}/cancel`, { reason }),
            'Campaign cancelled',
          );
        }}
      />

      {/* Delete confirm */}
      <ConfirmDialog
        open={action === 'delete'}
        title={`Delete “${campaign.name}”?`}
        message="The campaign and its recipient results are removed permanently. This cannot be undone."
        confirmLabel="Delete campaign"
        danger
        loading={busy}
        onCancel={() => setAction(null)}
        onConfirm={() => {
          void (async () => {
            const deleted = await run(
              'Delete',
              () => api.del(`/campaigns/${campaignId}`),
              'Campaign deleted',
            );
            if (deleted) navigate('/campaigns');
          })();
        }}
      />
    </div>
  );
}
