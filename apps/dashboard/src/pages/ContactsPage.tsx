import { useEffect, useMemo, useState } from 'react';
import { api, downloadFile, errorMessage } from '../lib/api';
import { useAsyncData, useDebounced } from '../lib/hooks';
import { formatDate, formatNumber } from '../lib/format';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Input, Select } from '../components/Input';
import { FormField } from '../components/FormField';
import { Table, TBody, Td, Th, THead, Tr } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { Badge, ContactStatusBadge } from '../components/Badge';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Modal } from '../components/Modal';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import { ContactFormModal } from './ContactFormModal';
import { ContactImportModal } from './ContactImportModal';
import type { Contact, MailingList, Paginated } from '../lib/types';

type SortField = 'created_at' | 'email' | 'status';

export default function ContactsPage() {
  const toast = useToast();

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [listId, setListId] = useState('');
  const [tag, setTag] = useState('');
  const [sort, setSort] = useState<SortField>('created_at');
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<Contact | null>(null);
  const [deleting, setDeleting] = useState<Contact | null>(null);
  const [suppressing, setSuppressing] = useState<Contact | null>(null);
  const [unsuppressing, setUnsuppressing] = useState<Contact | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [bulkListOpen, setBulkListOpen] = useState(false);
  const [bulkListId, setBulkListId] = useState('');
  const [bulkSuppressOpen, setBulkSuppressOpen] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const debouncedSearch = useDebounced(search, 300);
  const debouncedTag = useDebounced(tag, 400);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, status, listId, debouncedTag]);

  const lists = useAsyncData<Paginated<MailingList>>(
    () => api.get<Paginated<MailingList>>('/lists', { query: { page: 1, pageSize: 200 } }),
    [],
  );

  const contacts = useAsyncData<Paginated<Contact>>(
    () =>
      api.get<Paginated<Contact>>('/contacts', {
        query: {
          search: debouncedSearch,
          status,
          listId,
          tag: debouncedTag,
          page,
          pageSize,
          sort,
          order,
        },
      }),
    [debouncedSearch, status, listId, debouncedTag, page, pageSize, sort, order],
  );

  const items = contacts.data?.items ?? [];
  const total = contacts.data?.total ?? 0;
  const listOptions = lists.data?.items ?? [];

  const allSelected = items.length > 0 && items.every((item) => selected.has(item.id));
  const someSelected = items.some((item) => selected.has(item.id));

  const toggleAll = () => {
    setSelected((current) => {
      const next = new Set(current);
      if (allSelected) items.forEach((item) => next.delete(item.id));
      else items.forEach((item) => next.add(item.id));
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSort = (field: SortField) => {
    if (sort === field) setOrder((current) => (current === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(field);
      setOrder('asc');
    }
  };

  const run = async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    try {
      await action();
      if (successMessage) toast.success(successMessage);
      contacts.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'The action failed.'));
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = async () => {
    try {
      await downloadFile('/contacts/export', {
        query: { listId: listId || undefined, status: status || undefined },
        filename: 'contacts.csv',
      });
      toast.success('Export started', 'Your CSV download is starting.');
    } catch (err) {
      toast.error(errorMessage(err, 'Export failed.'));
    }
  };

  const selectedIds = useMemo(() => [...selected], [selected]);

  const bulkSuppress = async () => {
    setBusy(true);
    let done = 0;
    try {
      for (const id of selectedIds) {
        await api.post(`/contacts/${id}/suppress`, { reason: 'manual' });
        done += 1;
      }
      toast.success(`${formatNumber(done)} contacts suppressed`);
      setSelected(new Set());
      contacts.reload();
    } catch (err) {
      toast.error(errorMessage(err, `Suppressed ${done} contacts before the error.`));
      contacts.reload();
    } finally {
      setBusy(false);
      setBulkSuppressOpen(false);
    }
  };

  const bulkDelete = async () => {
    setBusy(true);
    let done = 0;
    try {
      for (const id of selectedIds) {
        await api.del(`/contacts/${id}`);
        done += 1;
      }
      toast.success(`${formatNumber(done)} contacts deleted`);
      setSelected(new Set());
      contacts.reload();
    } catch (err) {
      toast.error(errorMessage(err, `Deleted ${done} contacts before the error.`));
      contacts.reload();
    } finally {
      setBusy(false);
      setBulkDeleteOpen(false);
    }
  };

  const bulkAddToList = async () => {
    if (!bulkListId) return;
    setBusy(true);
    try {
      const data = await api.post<{
        added: number;
        alreadyMember: number;
        skippedSuppressed: number;
      }>(`/lists/${bulkListId}/members`, { contactIds: selectedIds });
      toast.success(
        `${formatNumber(data.added)} added to the list`,
        `${formatNumber(data.alreadyMember)} were already members, ${formatNumber(data.skippedSuppressed)} skipped (suppressed).`,
      );
      setBulkListOpen(false);
      setSelected(new Set());
      contacts.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not add contacts to the list.'));
    } finally {
      setBusy(false);
    }
  };

  const hasFilters = Boolean(debouncedSearch || status || listId || debouncedTag);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Icon
            name="search"
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
          />
          <Input
            type="search"
            aria-label="Search contacts"
            placeholder="Search by email, name or company…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-9"
          />
        </div>
        <Button
          variant="secondary"
          icon={<Icon name="download" className="h-4 w-4" />}
          onClick={() => void exportCsv()}
        >
          Export CSV
        </Button>
        <Button
          variant="secondary"
          icon={<Icon name="upload" className="h-4 w-4" />}
          onClick={() => setImportOpen(true)}
        >
          Import CSV
        </Button>
        <Button icon={<Icon name="plus" className="h-4 w-4" />} onClick={() => setCreateOpen(true)}>
          Add contact
        </Button>
      </div>

      {/* Filters */}
      <div className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-4">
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
        <FormField label="List">
          <Select
            value={listId}
            onChange={(event) => setListId(event.target.value)}
            disabled={lists.loading}
          >
            <option value="">All lists</option>
            {listOptions.map((list) => (
              <option key={list.id} value={list.id}>
                {list.name} ({list.stats.total})
              </option>
            ))}
          </Select>
        </FormField>
        <FormField label="Tag" hint="Exact tag match">
          <Input
            value={tag}
            onChange={(event) => setTag(event.target.value)}
            placeholder="e.g. vip"
          />
        </FormField>
        <div className="flex items-end">
          <Button
            variant="ghost"
            className="w-full"
            disabled={!hasFilters}
            onClick={() => {
              setSearch('');
              setStatus('');
              setListId('');
              setTag('');
            }}
          >
            Clear filters
          </Button>
        </div>
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3"
          role="region"
          aria-label="Bulk actions"
        >
          <p className="mr-auto text-sm font-medium text-blue-900">
            {formatNumber(selected.size)} selected
          </p>
          <Button size="sm" variant="secondary" onClick={() => setBulkListOpen(true)}>
            Add to list
          </Button>
          <Button size="sm" variant="warning" onClick={() => setBulkSuppressOpen(true)}>
            Suppress
          </Button>
          <Button size="sm" variant="danger" onClick={() => setBulkDeleteOpen(true)}>
            Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear selection
          </Button>
        </div>
      ) : null}

      <Card padding="none">
        {contacts.loading && !contacts.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={6} />
          </div>
        ) : contacts.error && !contacts.data ? (
          <EmptyState
            icon="alert"
            title="Could not load contacts"
            description={
              contacts.error instanceof Error ? contacts.error.message : 'Unexpected error.'
            }
            action={<Button onClick={contacts.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="users"
            title={hasFilters ? 'No contacts match these filters' : 'No contacts yet'}
            description={
              hasFilters
                ? 'Try a different search term or clear the filters.'
                : 'Add your first contact manually or import a CSV file to get started.'
            }
            action={
              hasFilters ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearch('');
                    setStatus('');
                    setListId('');
                    setTag('');
                  }}
                >
                  Clear filters
                </Button>
              ) : (
                <>
                  <Button
                    icon={<Icon name="plus" className="h-4 w-4" />}
                    onClick={() => setCreateOpen(true)}
                  >
                    Add contact
                  </Button>
                  <Button
                    variant="secondary"
                    icon={<Icon name="upload" className="h-4 w-4" />}
                    onClick={() => setImportOpen(true)}
                  >
                    Import CSV
                  </Button>
                </>
              )
            }
          />
        ) : (
          <>
            <Table caption="Contacts">
              <THead>
                <Th className="w-10">
                  <input
                    type="checkbox"
                    aria-label="Select all contacts on this page"
                    checked={allSelected}
                    ref={(node) => {
                      if (node) node.indeterminate = !allSelected && someSelected;
                    }}
                    onChange={toggleAll}
                    className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                  />
                </Th>
                <Th
                  sortable
                  active={sort === 'email'}
                  direction={order}
                  onSort={() => toggleSort('email')}
                >
                  Email
                </Th>
                <Th
                  sortable
                  active={sort === 'status'}
                  direction={order}
                  onSort={() => toggleSort('status')}
                >
                  Status
                </Th>
                <Th>Lists</Th>
                <Th>Tags</Th>
                <Th>Source</Th>
                <Th
                  sortable
                  active={sort === 'created_at'}
                  direction={order}
                  onSort={() => toggleSort('created_at')}
                >
                  Created
                </Th>
                <Th align="right">Actions</Th>
              </THead>
              <TBody>
                {items.map((contact) => (
                  <Tr key={contact.id} selected={selected.has(contact.id)}>
                    <Td>
                      <input
                        type="checkbox"
                        aria-label={`Select ${contact.email}`}
                        checked={selected.has(contact.id)}
                        onChange={() => toggleOne(contact.id)}
                        className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                      />
                    </Td>
                    <Td>
                      <p className="font-medium text-slate-900">{contact.email}</p>
                      {(contact.firstName || contact.lastName || contact.company) && (
                        <p className="text-xs text-slate-500">
                          {[contact.firstName, contact.lastName].filter(Boolean).join(' ')}
                          {contact.company ? ` · ${contact.company}` : ''}
                        </p>
                      )}
                    </Td>
                    <Td>
                      <ContactStatusBadge status={contact.status} suppressed={contact.suppressed} />
                    </Td>
                    <Td>
                      {contact.lists.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {contact.lists.map((list) => (
                            <Badge key={list.id} tone="blue">
                              {list.name}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </Td>
                    <Td>
                      {contact.tags.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {contact.tags.map((value) => (
                            <Badge key={value} tone="slate" icon="tag">
                              {value}
                            </Badge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      )}
                    </Td>
                    <Td className="text-xs text-slate-500">{contact.source ?? '—'}</Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {formatDate(contact.createdAt)}
                    </Td>
                    <Td align="right">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => setEditing(contact)}
                          aria-label={`Edit ${contact.email}`}
                          title="Edit"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                        >
                          <Icon name="edit" className="h-4 w-4" />
                        </button>
                        {contact.suppressed ? (
                          <button
                            type="button"
                            onClick={() => setUnsuppressing(contact)}
                            aria-label={`Remove suppression from ${contact.email}`}
                            title="Remove suppression (admin override)"
                            className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-emerald-600"
                          >
                            <Icon name="shield" className="h-4 w-4" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setSuppressing(contact)}
                            aria-label={`Suppress ${contact.email}`}
                            title="Suppress"
                            className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-amber-600"
                          >
                            <Icon name="ban" className="h-4 w-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setDeleting(contact)}
                          aria-label={`Delete ${contact.email}`}
                          title="Delete"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-red-600"
                        >
                          <Icon name="trash" className="h-4 w-4" />
                        </button>
                      </div>
                    </Td>
                  </Tr>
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

      {/* Create / edit */}
      <ContactFormModal
        open={createOpen || editing !== null}
        contact={editing}
        lists={listOptions}
        onClose={() => {
          setCreateOpen(false);
          setEditing(null);
        }}
        onSaved={contacts.reload}
      />

      {/* CSV import */}
      <ContactImportModal
        open={importOpen}
        lists={listOptions}
        onClose={() => setImportOpen(false)}
        onImported={contacts.reload}
      />

      {/* Single delete */}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this contact?"
        message={
          <>
            <strong>{deleting?.email}</strong> will be removed permanently. Suppressions are kept so
            the address stays blocked, but the contact itself cannot be recovered.
          </>
        }
        confirmLabel="Delete contact"
        danger
        loading={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void run(async () => {
            await api.del(`/contacts/${target.id}`);
            setDeleting(null);
            setSelected((current) => {
              const next = new Set(current);
              next.delete(target.id);
              return next;
            });
          }, 'Contact deleted');
        }}
      />

      {/* Single suppress */}
      <ConfirmDialog
        open={suppressing !== null}
        title="Suppress this address?"
        message={
          <>
            <strong>{suppressing?.email}</strong> will stop receiving all email immediately. This is
            recorded in the audit log.
          </>
        }
        reasonLabel="Reason (optional)"
        confirmLabel="Suppress"
        danger
        loading={busy}
        onCancel={() => setSuppressing(null)}
        onConfirm={(reason) => {
          const target = suppressing;
          if (!target) return;
          void run(async () => {
            await api.post(`/contacts/${target.id}/suppress`, {
              reason: 'manual',
              detail: reason || undefined,
            });
            setSuppressing(null);
          }, 'Address suppressed');
        }}
      />

      {/* Single unsuppress */}
      <ConfirmDialog
        open={unsuppressing !== null}
        title="Remove suppression?"
        message={
          <>
            This is an admin override for <strong>{unsuppressing?.email}</strong>. The address will
            become deliverable again and the action is written to the audit log.
          </>
        }
        confirmLabel="Remove suppression"
        loading={busy}
        onCancel={() => setUnsuppressing(null)}
        onConfirm={() => {
          const target = unsuppressing;
          if (!target) return;
          void run(async () => {
            await api.del(`/contacts/${target.id}/suppression`);
            setUnsuppressing(null);
          }, 'Suppression removed');
        }}
      />

      {/* Bulk: add to list */}
      <Modal
        open={bulkListOpen}
        title={`Add ${selected.size} contacts to a list`}
        onClose={() => setBulkListOpen(false)}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setBulkListOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button loading={busy} disabled={!bulkListId} onClick={() => void bulkAddToList()}>
              Add to list
            </Button>
          </>
        }
      >
        <FormField label="List" hint="Contacts already in the list are counted separately.">
          <Select value={bulkListId} onChange={(event) => setBulkListId(event.target.value)}>
            <option value="">Choose a list…</option>
            {listOptions.map((list) => (
              <option key={list.id} value={list.id}>
                {list.name} ({list.stats.total})
              </option>
            ))}
          </Select>
        </FormField>
      </Modal>

      {/* Bulk: suppress */}
      <ConfirmDialog
        open={bulkSuppressOpen}
        title={`Suppress ${selected.size} addresses?`}
        message="All selected contacts will stop receiving email immediately. Suppressed addresses can only be restored manually, one at a time."
        confirmLabel="Suppress all"
        danger
        loading={busy}
        onCancel={() => setBulkSuppressOpen(false)}
        onConfirm={() => void bulkSuppress()}
      />

      {/* Bulk: delete */}
      <ConfirmDialog
        open={bulkDeleteOpen}
        title={`Delete ${selected.size} contacts?`}
        message="Selected contacts will be deleted permanently. Suppressions are kept so those addresses stay blocked."
        confirmLabel="Delete all"
        danger
        loading={busy}
        onCancel={() => setBulkDeleteOpen(false)}
        onConfirm={() => void bulkDelete()}
      />
    </div>
  );
}
