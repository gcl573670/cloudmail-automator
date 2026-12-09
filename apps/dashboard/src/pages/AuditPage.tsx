import { useState } from 'react';
import { api } from '../lib/api';
import { useAsyncData, useDebounced } from '../lib/hooks';
import { formatDateTime, formatNumber } from '../lib/format';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { Badge } from '../components/Badge';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import type { AuditEntry, Paginated } from '../lib/types';

const ACTOR_TONES: Record<string, 'blue' | 'slate' | 'amber' | 'green'> = {
  user: 'blue',
  system: 'slate',
  cron: 'amber',
  contact: 'green',
};

export default function AuditPage() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [actionFilter, setActionFilter] = useState('');
  const debouncedAction = useDebounced(actionFilter, 350);
  const [expanded, setExpanded] = useState<string | null>(null);

  const entries = useAsyncData<Paginated<AuditEntry>>(
    () =>
      api.get<Paginated<AuditEntry>>('/audit', {
        query: { page, pageSize, action: debouncedAction },
      }),
    [page, pageSize, debouncedAction],
  );

  const items = entries.data?.items ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-500">
          Every sensitive action is recorded here: sign-ins, imports, campaign launches, suppression
          changes and settings updates.
        </p>
        <div className="w-full max-w-xs">
          <Input
            type="search"
            value={actionFilter}
            onChange={(event) => {
              setActionFilter(event.target.value);
              setPage(1);
            }}
            placeholder="Filter by action, e.g. campaign."
            aria-label="Filter audit entries by action"
          />
        </div>
      </div>

      <Card padding="none">
        {entries.loading && !entries.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={6} />
          </div>
        ) : entries.error && !entries.data ? (
          <EmptyState
            icon="alert"
            title="Could not load the audit log"
            description={
              entries.error instanceof Error ? entries.error.message : 'Unexpected error.'
            }
            action={<Button onClick={entries.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="audit"
            title={debouncedAction ? 'No matching entries' : 'No activity yet'}
            description={
              debouncedAction
                ? 'No audit entries match this action filter.'
                : 'Actions performed in the dashboard will appear here.'
            }
          />
        ) : (
          <>
            <Table caption="Audit log">
              <THead>
                <Th>When</Th>
                <Th>Action</Th>
                <Th>Actor</Th>
                <Th>Target</Th>
                <Th>IP address</Th>
                <Th align="right">Details</Th>
              </THead>
              <TBody>
                {items.map((entry) => (
                  <tr key={entry.id} className="transition hover:bg-slate-50">
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {formatDateTime(entry.createdAt)}
                    </Td>
                    <Td>
                      <span className="font-mono text-xs font-medium text-slate-800">
                        {entry.action}
                      </span>
                    </Td>
                    <Td>
                      <Badge tone={ACTOR_TONES[entry.actorType] ?? 'slate'}>
                        {entry.actorType}
                      </Badge>
                    </Td>
                    <Td className="text-xs text-slate-500">
                      {entry.targetType ? (
                        <span>
                          {entry.targetType}
                          {entry.targetId ? (
                            <span className="block max-w-[12rem] truncate font-mono text-[11px] text-slate-400">
                              {entry.targetId}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        '—'
                      )}
                    </Td>
                    <Td className="whitespace-nowrap font-mono text-xs text-slate-500">
                      {entry.ipAddress ?? '—'}
                    </Td>
                    <Td align="right">
                      {Object.keys(entry.metadata ?? {}).length > 0 ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-expanded={expanded === entry.id}
                          onClick={() =>
                            setExpanded((current) => (current === entry.id ? null : entry.id))
                          }
                        >
                          {expanded === entry.id ? 'Hide' : 'View'}
                        </Button>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </Td>
                  </tr>
                ))}
                {expanded
                  ? items
                      .filter((entry) => entry.id === expanded)
                      .map((entry) => (
                        <tr key={`${entry.id}-meta`} className="bg-slate-50">
                          <Td colSpan={6}>
                            <pre className="overflow-x-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">
                              {JSON.stringify(entry.metadata, null, 2)}
                            </pre>
                          </Td>
                        </tr>
                      ))
                  : null}
              </TBody>
            </Table>
            <Pagination
              page={page}
              pageSize={pageSize}
              total={entries.data?.total ?? 0}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
            <p className="border-t border-slate-100 px-5 py-3 text-xs text-slate-400">
              Showing {formatNumber(items.length)} of {formatNumber(entries.data?.total ?? 0)}{' '}
              entries — the audit log is append-only and cannot be edited.
            </p>
          </>
        )}
      </Card>
    </div>
  );
}
