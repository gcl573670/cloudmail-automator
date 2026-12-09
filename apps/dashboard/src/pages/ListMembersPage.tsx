import { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData, useDebounced } from '../lib/hooks';
import { formatDate, formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import { usePageTitle } from '../components/Layout';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Select } from '../components/Input';
import { CheckboxRow } from '../components/Checkbox';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { ContactStatusBadge } from '../components/Badge';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock, Skeleton } from '../components/Spinner';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Contact, MailingList, Paginated } from '../lib/types';

export interface ListMembersPageProps {
  listId: string;
}

export default function ListMembersPage({ listId }: ListMembersPageProps) {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState<Contact | null>(null);
  const [busy, setBusy] = useState(false);

  const debouncedSearch = useDebounced(search, 300);
  useEffect(() => setPage(1), [debouncedSearch, status]);

  // The API has no GET /api/lists/:id, so the list is located inside GET /api/lists.
  const lists = useAsyncData<Paginated<MailingList>>(
    () => api.get<Paginated<MailingList>>('/lists', { query: { page: 1, pageSize: 200 } }),
    [],
  );
  const list = lists.data?.items.find((item) => item.id === listId) ?? null;

  usePageTitle(list ? list.name : 'List');

  const members = useAsyncData<Paginated<Contact>>(
    () =>
      api.get<Paginated<Contact>>(`/lists/${listId}/members`, {
        query: { search: debouncedSearch, status, page, pageSize },
      }),
    [listId, debouncedSearch, status, page, pageSize],
    { enabled: Boolean(listId) },
  );

  const items = members.data?.items ?? [];
  const total = members.data?.total ?? 0;

  const removeMember = async () => {
    if (!removing) return;
    setBusy(true);
    try {
      await api.del(`/lists/${listId}/members/${removing.id}`);
      toast.success('Removed from list', `${removing.email} is no longer a member.`);
      setRemoving(null);
      members.reload();
      lists.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not remove the member.'));
    } finally {
      setBusy(false);
    }
  };

  if (lists.loading && !lists.data) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-56" />
        <Card>
          <LoadingBlock label="Loading list…" />
        </Card>
      </div>
    );
  }

  if (!list) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white">
        <EmptyState
          icon="list"
          title="List not found"
          description="This list may have been deleted."
          action={<Button onClick={() => navigate('/lists')}>Back to lists</Button>}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon name="chevronLeft" className="h-4 w-4" />}
            onClick={() => navigate('/lists')}
          >
            All lists
          </Button>
          {list.description ? (
            <p className="mt-1 max-w-2xl text-sm text-slate-500">{list.description}</p>
          ) : null}
        </div>
        <Button icon={<Icon name="plus" className="h-4 w-4" />} onClick={() => setAddOpen(true)}>
          Add contacts
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[
          { label: 'Total members', value: list.stats.total, className: 'text-slate-900' },
          { label: 'Subscribed', value: list.stats.subscribed, className: 'text-emerald-600' },
          { label: 'Pending', value: list.stats.pending, className: 'text-amber-600' },
          { label: 'Unsubscribed', value: list.stats.unsubscribed, className: 'text-slate-500' },
          { label: 'Suppressed', value: list.stats.suppressed, className: 'text-red-600' },
        ].map((entry) => (
          <div key={entry.label} className="rounded-xl border border-slate-200 bg-white p-3.5">
            <p className="text-xs text-slate-500">{entry.label}</p>
            <p className={`mt-1 text-xl font-semibold tabular-nums ${entry.className}`}>
              {formatNumber(entry.value)}
            </p>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-3">
        <div className="min-w-56 flex-1">
          <FormField label="Search members">
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Email, name or company…"
            />
          </FormField>
        </div>
        <div className="w-48">
          <FormField label="Status">
            <Select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">All statuses</option>
              <option value="pending">Pending</option>
              <option value="subscribed">Subscribed</option>
              <option value="unsubscribed">Unsubscribed</option>
              <option value="bounced">Bounced</option>
              <option value="complained">Complained</option>
            </Select>
          </FormField>
        </div>
      </div>

      <Card padding="none">
        {members.loading && !members.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={5} />
          </div>
        ) : members.error && !members.data ? (
          <EmptyState
            icon="alert"
            title="Could not load members"
            description={
              members.error instanceof Error ? members.error.message : 'Unexpected error.'
            }
            action={<Button onClick={members.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="users"
            title={debouncedSearch || status ? 'No members match' : 'This list is empty'}
            description={
              debouncedSearch || status
                ? 'Try a different search or status filter.'
                : 'Add existing contacts to this list, or import a CSV directly into it.'
            }
            action={
              <Button
                icon={<Icon name="plus" className="h-4 w-4" />}
                onClick={() => setAddOpen(true)}
              >
                Add contacts
              </Button>
            }
          />
        ) : (
          <>
            <Table caption={`Members of ${list.name}`}>
              <THead>
                <Th>Email</Th>
                <Th>Status</Th>
                <Th>Tags</Th>
                <Th>Added</Th>
                <Th align="right">Actions</Th>
              </THead>
              <TBody>
                {items.map((contact) => (
                  <tr key={contact.id} className="transition hover:bg-slate-50">
                    <Td>
                      <p className="font-medium text-slate-900">{contact.email}</p>
                      {(contact.firstName || contact.lastName) && (
                        <p className="text-xs text-slate-500">
                          {[contact.firstName, contact.lastName].filter(Boolean).join(' ')}
                        </p>
                      )}
                    </Td>
                    <Td>
                      <ContactStatusBadge status={contact.status} suppressed={contact.suppressed} />
                    </Td>
                    <Td className="text-xs text-slate-500">
                      {contact.tags.length > 0 ? contact.tags.join(', ') : '—'}
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {formatDate(contact.createdAt)}
                    </Td>
                    <Td align="right">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => navigate('/contacts')}
                          aria-label={`Open ${contact.email} in contacts`}
                          title="Open in contacts"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                        >
                          <Icon name="external" className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRemoving(contact)}
                          aria-label={`Remove ${contact.email} from this list`}
                          title="Remove from list"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-red-600"
                        >
                          <Icon name="trash" className="h-4 w-4" />
                        </button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
            <Pagination
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        )}
      </Card>

      <AddMembersModal
        open={addOpen}
        listId={listId}
        onClose={() => setAddOpen(false)}
        onAdded={() => {
          members.reload();
          lists.reload();
        }}
      />

      <ConfirmDialog
        open={removing !== null}
        title="Remove from list?"
        message={
          <>
            <strong>{removing?.email}</strong> will be removed from “{list.name}”. The contact
            itself stays in your account.
          </>
        }
        confirmLabel="Remove from list"
        danger
        loading={busy}
        onCancel={() => setRemoving(null)}
        onConfirm={() => void removeMember()}
      />
    </div>
  );
}

function AddMembersModal({
  open,
  listId,
  onClose,
  onAdded,
}: {
  open: boolean;
  listId: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const debouncedSearch = useDebounced(search, 300);

  const results = useAsyncData<Paginated<Contact>>(
    () =>
      api.get<Paginated<Contact>>('/contacts', {
        query: { search: debouncedSearch, status: 'subscribed', page: 1, pageSize: 25 },
      }),
    [debouncedSearch],
    { enabled: open },
  );

  const close = () => {
    setSearch('');
    setPicked([]);
    setError(null);
    onClose();
  };

  const add = async () => {
    if (picked.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const data = await api.post<{
        added: number;
        alreadyMember: number;
        skippedSuppressed: number;
      }>(`/lists/${listId}/members`, { contactIds: picked });
      toast.success(
        `${formatNumber(data.added)} contacts added`,
        `${formatNumber(data.alreadyMember)} already in the list, ${formatNumber(data.skippedSuppressed)} skipped.`,
      );
      onAdded();
      close();
    } catch (err) {
      setError(errorMessage(err, 'Could not add the selected contacts.'));
    } finally {
      setBusy(false);
    }
  };

  const items = results.data?.items ?? [];
  const toggle = (id: string) =>
    setPicked((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );

  return (
    <Modal
      open={open}
      title="Add contacts to this list"
      description="Search subscribed contacts and select the ones to add."
      onClose={close}
      size="lg"
      closeOnBackdrop={!busy}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button loading={busy} disabled={picked.length === 0} onClick={() => void add()}>
            Add {picked.length > 0 ? `${picked.length} ` : ''}contacts
          </Button>
        </>
      }
    >
      {error ? (
        <div
          role="alert"
          className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      <FormField label="Search contacts">
        <Input
          type="search"
          autoFocus
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Type an email or name…"
        />
      </FormField>

      <div className="mt-3 max-h-72 overflow-y-auto rounded-lg border border-slate-200 cm-scrollbar-thin">
        {results.loading && !results.data ? (
          <LoadingBlock label="Searching…" />
        ) : items.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-500">
            {debouncedSearch ? 'No subscribed contacts found.' : 'No subscribed contacts yet.'}
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {items.map((contact) => (
              <li key={contact.id}>
                <CheckboxRow
                  id={`pick-${contact.id}`}
                  className="px-3 py-2.5 hover:bg-slate-50"
                  label={
                    <span>
                      <span className="font-medium text-slate-800">{contact.email}</span>
                      {(contact.firstName || contact.company) && (
                        <span className="ml-2 text-xs text-slate-500">
                          {[contact.firstName, contact.lastName].filter(Boolean).join(' ')}
                          {contact.company ? ` · ${contact.company}` : ''}
                        </span>
                      )}
                    </span>
                  }
                  checked={picked.includes(contact.id)}
                  onChange={() => toggle(contact.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Showing the first {items.length} subscribed matches. Refine the search to find more.
      </p>
    </Modal>
  );
}
