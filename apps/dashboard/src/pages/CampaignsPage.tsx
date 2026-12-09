import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData, useDebounced } from '../lib/hooks';
import { formatDate, formatDateTime, formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Input, Select } from '../components/Input';
import { FormField } from '../components/FormField';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { CampaignStatusBadge } from '../components/Badge';
import { ProgressBar } from '../components/ProgressBar';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Campaign, CampaignStatus, Paginated } from '../lib/types';

const STATUS_FILTERS: { value: '' | CampaignStatus; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'draft', label: 'Drafts' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'queued', label: 'Queued' },
  { value: 'processing', label: 'Processing' },
  { value: 'paused', label: 'Paused' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];

export default function CampaignsPage() {
  const toast = useToast();
  const [status, setStatus] = useState<'' | CampaignStatus>('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [deleting, setDeleting] = useState<Campaign | null>(null);
  const [busy, setBusy] = useState(false);

  const debouncedSearch = useDebounced(search, 300);

  const campaigns = useAsyncData<Paginated<Campaign>>(
    () =>
      api.get<Paginated<Campaign>>('/campaigns', {
        query: { status, search: debouncedSearch, page, pageSize },
      }),
    [status, debouncedSearch, page, pageSize],
  );

  const items = campaigns.data?.items ?? [];

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.del(`/campaigns/${deleting.id}`);
      toast.success('Campaign deleted');
      setDeleting(null);
      campaigns.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Only draft, cancelled or failed campaigns can be deleted.'));
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  };

  const canDelete = (campaign: Campaign) =>
    campaign.status === 'draft' || campaign.status === 'cancelled' || campaign.status === 'failed';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-56 flex-1">
          <Icon
            name="search"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
          />
          <Input
            type="search"
            aria-label="Search campaigns"
            placeholder="Search campaigns…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
            className="pl-9"
          />
        </div>
        <div className="w-44">
          <FormField label="Status">
            <Select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as '' | CampaignStatus);
                setPage(1);
              }}
            >
              {STATUS_FILTERS.map((entry) => (
                <option key={entry.value || 'all'} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
        <Button
          icon={<Icon name="plus" className="h-4 w-4" />}
          onClick={() => navigate('/campaigns/new')}
          className="self-end"
        >
          New campaign
        </Button>
      </div>

      <Card padding="none">
        {campaigns.loading && !campaigns.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={6} />
          </div>
        ) : campaigns.error && !campaigns.data ? (
          <EmptyState
            icon="alert"
            title="Could not load campaigns"
            description={
              campaigns.error instanceof Error ? campaigns.error.message : 'Unexpected error.'
            }
            action={<Button onClick={campaigns.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="campaign"
            title={status || debouncedSearch ? 'No campaigns match' : 'No campaigns yet'}
            description={
              status || debouncedSearch
                ? 'Try another status filter or search term.'
                : 'Create a campaign: pick a template, choose your lists, review and send.'
            }
            action={
              <Button
                icon={<Icon name="plus" className="h-4 w-4" />}
                onClick={() => navigate('/campaigns/new')}
              >
                Create campaign
              </Button>
            }
          />
        ) : (
          <>
            <Table caption="Campaigns">
              <THead>
                <Th>Campaign</Th>
                <Th>Status</Th>
                <Th className="w-48">Progress</Th>
                <Th align="right">Recipients</Th>
                <Th align="right">Sent</Th>
                <Th align="right">Failed</Th>
                <Th>Schedule / created</Th>
                <Th align="right">Actions</Th>
              </THead>
              <TBody>
                {items.map((campaign) => (
                  <tr key={campaign.id} className="transition hover:bg-slate-50">
                    <Td>
                      <button
                        type="button"
                        onClick={() => navigate(`/campaigns/${campaign.id}`)}
                        className="text-left"
                      >
                        <span className="font-medium text-blue-700 underline-offset-2 hover:underline">
                          {campaign.name}
                        </span>
                        <span className="mt-0.5 block max-w-64 truncate text-xs text-slate-500">
                          {campaign.subject}
                        </span>
                      </button>
                    </Td>
                    <Td>
                      <CampaignStatusBadge status={campaign.status} />
                    </Td>
                    <Td>
                      <ProgressBar
                        value={campaign.progress?.percent ?? 0}
                        size="sm"
                        label={`${formatNumber(campaign.progress?.processed ?? 0)} of ${formatNumber(campaign.progress?.total ?? 0)} processed`}
                        tone={
                          campaign.status === 'failed'
                            ? 'red'
                            : campaign.status === 'completed'
                              ? 'green'
                              : 'blue'
                        }
                      />
                    </Td>
                    <Td align="right" className="tabular-nums">
                      {formatNumber(campaign.totalRecipients)}
                    </Td>
                    <Td align="right" className="tabular-nums text-emerald-600">
                      {formatNumber(campaign.sentCount)}
                    </Td>
                    <Td align="right" className="tabular-nums text-red-600">
                      {formatNumber(campaign.failedCount)}
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {campaign.scheduledAt ? (
                        <span className="inline-flex items-center gap-1">
                          <Icon name="clock" className="h-3.5 w-3.5" />
                          {formatDateTime(campaign.scheduledAt)}
                        </span>
                      ) : (
                        formatDate(campaign.createdAt)
                      )}
                    </Td>
                    <Td align="right">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => navigate(`/campaigns/${campaign.id}`)}
                          aria-label={`Open ${campaign.name}`}
                          title="Open campaign"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                        >
                          <Icon name="eye" className="h-4 w-4" />
                        </button>
                        {canDelete(campaign) ? (
                          <button
                            type="button"
                            onClick={() => setDeleting(campaign)}
                            aria-label={`Delete ${campaign.name}`}
                            title="Delete campaign"
                            className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-red-600"
                          >
                            <Icon name="trash" className="h-4 w-4" />
                          </button>
                        ) : null}
                      </div>
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
            <Pagination
              page={page}
              pageSize={pageSize}
              total={campaigns.data?.total ?? 0}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        )}
      </Card>

      <ConfirmDialog
        open={deleting !== null}
        title="Delete this campaign?"
        message={
          <>
            <strong>{deleting?.name}</strong> and its recipient results will be deleted. Only draft,
            cancelled or failed campaigns can be deleted.
          </>
        }
        confirmLabel="Delete campaign"
        danger
        loading={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
