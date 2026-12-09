import { api } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import {
  formatDayShort,
  formatNumber,
  formatPercent,
  formatRelative,
  formatTime,
} from '../lib/format';
import { Card } from '../components/Card';
import { StatCard } from '../components/StatCard';
import { Badge, CampaignStatusBadge, HealthBadge } from '../components/Badge';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { ProgressBar } from '../components/ProgressBar';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock, Skeleton } from '../components/Spinner';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { LineChart } from '../charts/LineChart';
import { DonutChart } from '../charts/DonutChart';
import { navigate } from '../lib/router';
import type { CampaignPerformance, DashboardStats } from '../lib/types';

export function humanizeAction(action: string): string {
  const text = action.replace(/[._]/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const CAMPAIGN_STATUS_COLORS: Record<string, string> = {
  draft: '#64748b',
  scheduled: '#2563eb',
  queued: '#4f46e5',
  processing: '#f59e0b',
  paused: '#8b5cf6',
  completed: '#10b981',
  failed: '#ef4444',
  cancelled: '#94a3b8',
};

export default function DashboardPage() {
  const { data, loading, error, reload } = useAsyncData<DashboardStats>(
    () => api.get<DashboardStats>('/dashboard/stats'),
    [],
  );

  if (error && !data) {
    return (
      <div className="rounded-xl border border-red-200 bg-white">
        <EmptyState
          icon="alert"
          title="Could not load the dashboard"
          description={error instanceof Error ? error.message : 'An unexpected error occurred.'}
          action={
            <Button onClick={reload} icon={<Icon name="refresh" className="h-4 w-4" />}>
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  const stats = data;
  const campaigns = stats?.campaigns;
  const sending = stats?.sending;
  const capacity = stats?.capacity;

  const campaignStatusItems = campaigns
    ? (Object.keys(CAMPAIGN_STATUS_COLORS) as (keyof typeof CAMPAIGN_STATUS_COLORS)[])
        .map((status) => ({
          label: status.charAt(0).toUpperCase() + status.slice(1),
          value: Number((campaigns as Record<string, number>)[status] ?? 0),
          color: CAMPAIGN_STATUS_COLORS[status],
        }))
        .filter((item) => item.value > 0)
    : [];

  return (
    <div className="space-y-5">
      {/* Stat cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Total contacts"
          value={formatNumber(stats?.contacts.total)}
          hint={`${formatNumber(stats?.contacts.pending)} pending · ${formatNumber(stats?.contacts.suppressed)} suppressed`}
          icon="users"
          loading={loading && !stats}
        />
        <StatCard
          label="Active subscribers"
          value={formatNumber(stats?.contacts.active)}
          hint={`${formatNumber(stats?.contacts.unsubscribed)} unsubscribed`}
          icon="check"
          tone="success"
          loading={loading && !stats}
        />
        <StatCard
          label="Campaigns"
          value={formatNumber(campaigns?.total)}
          hint={
            campaigns
              ? (
                  [
                    ['draft', campaigns.draft],
                    ['scheduled', campaigns.scheduled],
                    ['queued', campaigns.queued],
                    ['processing', campaigns.processing],
                    ['paused', campaigns.paused],
                    ['completed', campaigns.completed],
                    ['failed', campaigns.failed],
                    ['cancelled', campaigns.cancelled],
                  ] as Array<[string, number]>
                )
                  .filter(([, count]) => count > 0)
                  .map(([label, count]) => `${count} ${label}`)
                  .join(' · ') || 'No campaigns yet'
              : undefined
          }
          icon="campaign"
          loading={loading && !stats}
        />
        <StatCard
          label="Lists"
          value={formatNumber(stats?.lists.total)}
          hint="Mailing lists in your account"
          icon="list"
          loading={loading && !stats}
        />

        <StatCard
          label="Emails sent today"
          value={formatNumber(sending?.sentToday)}
          hint={`Capacity remaining: ${formatNumber(capacity?.remainingToday)} of ${formatNumber(capacity?.targetDailyLimit)}`}
          icon="bolt"
          tone="info"
          loading={loading && !stats}
        />
        <StatCard
          label="Emails sent this month"
          value={formatNumber(sending?.sentThisMonth)}
          hint="Across all providers"
          icon="calendar"
          loading={loading && !stats}
        />
        <StatCard
          label="Delivered"
          value={formatNumber(sending?.delivered)}
          hint={
            sending && sending.delivered + sending.bounced > 0
              ? `${formatPercent(sending.delivered, sending.delivered + sending.bounced)} of tracked deliveries`
              : 'Delivery events recorded'
          }
          icon="check"
          tone="success"
          loading={loading && !stats}
        />
        <StatCard
          label="Bounces"
          value={formatNumber(sending?.bounced)}
          hint="Hard and soft bounces"
          icon="alert"
          tone="danger"
          loading={loading && !stats}
        />
        <StatCard
          label="Spam complaints"
          value={formatNumber(sending?.complained)}
          hint="Complaints reported by providers"
          icon="shield"
          tone="danger"
          loading={loading && !stats}
        />
        <StatCard
          label="Unsubscribes"
          value={formatNumber(sending?.unsubscribed)}
          hint="From campaign links"
          icon="users"
          tone="warning"
          loading={loading && !stats}
        />
      </div>

      {/* Capacity + history */}
      <div className="grid gap-5 lg:grid-cols-3">
        <Card
          title="Daily sending capacity"
          description="Target versus what is safely available today."
          actions={
            <Button size="sm" variant="ghost" onClick={() => navigate('/providers')}>
              Providers
            </Button>
          }
        >
          {!stats ? (
            <Skeleton lines={5} />
          ) : (
            <div className="space-y-4">
              <div>
                <div className="flex items-baseline justify-between text-sm">
                  <span className="font-medium text-slate-700">Used today</span>
                  <span className="tabular-nums text-slate-900">
                    {formatNumber(capacity?.usedToday)} / {formatNumber(capacity?.targetDailyLimit)}
                  </span>
                </div>
                <ProgressBar
                  className="mt-2"
                  value={capacity?.usedToday ?? 0}
                  max={Math.max(capacity?.targetDailyLimit ?? 1, 1)}
                  label="Target daily limit used"
                  showValue
                  tone={
                    (capacity?.usedToday ?? 0) >= (capacity?.targetDailyLimit ?? 1) ? 'red' : 'blue'
                  }
                />
              </div>

              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-lg bg-slate-50 p-3">
                  <dt className="text-xs text-slate-500">Remaining today</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-slate-900">
                    {formatNumber(capacity?.remainingToday)}
                  </dd>
                </div>
                <div className="rounded-lg bg-slate-50 p-3">
                  <dt className="text-xs text-slate-500">Max daily limit</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-slate-900">
                    {formatNumber(capacity?.maxDailyLimit)}
                  </dd>
                </div>
              </dl>

              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Providers
                </h3>
                {capacity && capacity.providers.length > 0 ? (
                  <ul className="space-y-2">
                    {capacity.providers.map((provider) => (
                      <li
                        key={provider.slug}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-slate-800">
                            {provider.name}
                          </p>
                          <p className="text-xs text-slate-500">
                            {formatNumber(provider.sentToday)} sent today
                            {provider.remainingToday !== null
                              ? ` · ${formatNumber(provider.remainingToday)} left`
                              : ''}
                          </p>
                        </div>
                        <HealthBadge
                          status={provider.enabled ? provider.healthStatus : 'disabled'}
                        />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-slate-500">No providers configured yet.</p>
                )}
              </div>
            </div>
          )}
        </Card>

        <Card
          title="Sending history"
          description="Emails sent and delivered over the last 30 days."
          className="lg:col-span-2"
        >
          {!stats ? (
            <div className="py-4">
              <LoadingBlock label="Loading history…" />
            </div>
          ) : (
            <LineChart
              ariaLabel="Emails sent and delivered over the last 30 days"
              labels={stats.history.map((point) => formatDayShort(point.day))}
              series={[
                {
                  name: 'Sent',
                  color: '#2563eb',
                  values: stats.history.map((point) => point.sent),
                },
                {
                  name: 'Delivered',
                  color: '#10b981',
                  values: stats.history.map((point) => point.delivered),
                },
                {
                  name: 'Bounced',
                  color: '#ef4444',
                  values: stats.history.map((point) => point.bounced),
                },
              ]}
              emptyTitle="No sending activity yet"
              emptyDescription="Campaigns you send will show up here as daily totals."
            />
          )}
        </Card>
      </div>

      {/* Status split + performance */}
      <div className="grid gap-5 lg:grid-cols-3">
        <Card title="Campaign status" description="Where your campaigns stand right now.">
          {!stats ? (
            <Skeleton lines={4} />
          ) : (
            <DonutChart
              ariaLabel="Campaigns by status"
              items={campaignStatusItems}
              centerLabel={formatNumber(campaigns?.total ?? 0)}
              centerSubLabel="campaigns"
              emptyTitle="No campaigns yet"
            />
          )}
        </Card>

        <Card
          title="Campaign performance"
          description="Results from your most recent campaigns."
          className="lg:col-span-2"
          padding="none"
        >
          {!stats ? (
            <div className="p-5">
              <LoadingBlock label="Loading campaigns…" />
            </div>
          ) : stats.campaignPerformance.length === 0 ? (
            <EmptyState
              compact
              icon="campaign"
              title="No campaign results yet"
              description="Create and send your first campaign to see delivery numbers here."
              action={
                <Button size="sm" onClick={() => navigate('/campaigns/new')}>
                  New campaign
                </Button>
              }
            />
          ) : (
            <Table caption="Recent campaign performance">
              <THead>
                <Th>Campaign</Th>
                <Th>Status</Th>
                <Th align="right">Sent</Th>
                <Th align="right">Delivered</Th>
                <Th align="right">Bounced</Th>
                <Th align="right">Failed</Th>
              </THead>
              <TBody>
                {stats.campaignPerformance.map((row: CampaignPerformance) => (
                  <tr
                    key={row.campaignId}
                    className="cursor-pointer transition hover:bg-slate-50"
                    onClick={() => navigate(`/campaigns/${row.campaignId}`)}
                  >
                    <Td className="font-medium text-slate-900">{row.name}</Td>
                    <Td>
                      <CampaignStatusBadge status={row.status} />
                    </Td>
                    <Td align="right" className="tabular-nums">
                      {formatNumber(row.sent)}
                    </Td>
                    <Td align="right" className="tabular-nums text-emerald-600">
                      {formatNumber(row.delivered)}
                    </Td>
                    <Td align="right" className="tabular-nums text-amber-600">
                      {formatNumber(row.bounced)}
                    </Td>
                    <Td align="right" className="tabular-nums text-red-600">
                      {formatNumber(row.failed)}
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
          )}
        </Card>
      </div>

      {/* Activity */}
      <Card title="Recent activity" description="Latest actions from your account and the system.">
        {!stats ? (
          <Skeleton lines={4} />
        ) : stats.activity.length === 0 ? (
          <EmptyState
            compact
            icon="clock"
            title="No activity yet"
            description="Actions will appear here as you use CloudMail."
          />
        ) : (
          <ol className="divide-y divide-slate-100">
            {stats.activity.slice(0, 8).map((entry) => (
              <li key={entry.id} className="flex items-start gap-3 py-3">
                <span
                  aria-hidden="true"
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-blue-500"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-slate-700">
                    <span className="font-medium text-slate-900">
                      {humanizeAction(entry.action)}
                    </span>
                    {entry.targetType ? (
                      <span className="text-slate-500"> · {entry.targetType}</span>
                    ) : null}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                    <span>{formatRelative(entry.createdAt)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatTime(entry.createdAt)} UTC</span>
                    <Badge tone="slate">{entry.actorType}</Badge>
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
