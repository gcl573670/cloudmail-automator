import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import { formatDate, formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Textarea } from '../components/Input';
import { Table, TBody, Td, Th, THead } from '../components/Table';
import { Pagination } from '../components/Pagination';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { Modal } from '../components/Modal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { MailingList, Paginated } from '../lib/types';

interface ListFormState {
  id: string | null;
  name: string;
  description: string;
}

const EMPTY_FORM: ListFormState = { id: null, name: '', description: '' };

export default function ListsPage() {
  const toast = useToast();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [form, setForm] = useState<ListFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<MailingList | null>(null);
  const [busy, setBusy] = useState(false);

  const lists = useAsyncData<Paginated<MailingList>>(
    () => api.get<Paginated<MailingList>>('/lists', { query: { page, pageSize } }),
    [page, pageSize],
  );

  const items = lists.data?.items ?? [];

  const save = async () => {
    if (!form) return;
    if (!form.name.trim()) {
      setFormError('A list name is required.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      if (form.id) {
        await api.patch(`/lists/${form.id}`, {
          name: form.name.trim(),
          description: form.description.trim(),
        });
        toast.success('List updated');
      } else {
        await api.post('/lists', {
          name: form.name.trim(),
          description: form.description.trim(),
        });
        toast.success('List created', `${form.name.trim()} is ready for contacts.`);
      }
      setForm(null);
      lists.reload();
    } catch (err) {
      setFormError(errorMessage(err, 'Could not save the list.'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.del(`/lists/${deleting.id}`);
      toast.success('List deleted', 'Contacts were kept and are no longer in this list.');
      setDeleting(null);
      lists.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not delete the list.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-500">
          Group contacts into lists to target them with campaigns.
        </p>
        <Button
          icon={<Icon name="plus" className="h-4 w-4" />}
          onClick={() => {
            setFormError(null);
            setForm(EMPTY_FORM);
          }}
        >
          New list
        </Button>
      </div>

      <Card padding="none">
        {lists.loading && !lists.data ? (
          <div className="space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton lines={5} />
          </div>
        ) : lists.error && !lists.data ? (
          <EmptyState
            icon="alert"
            title="Could not load lists"
            description={lists.error instanceof Error ? lists.error.message : 'Unexpected error.'}
            action={<Button onClick={lists.reload}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon="list"
            title="No lists yet"
            description="Create a list to start grouping your contacts, for example “Newsletter” or “Customers”."
            action={
              <Button
                icon={<Icon name="plus" className="h-4 w-4" />}
                onClick={() => {
                  setFormError(null);
                  setForm(EMPTY_FORM);
                }}
              >
                Create your first list
              </Button>
            }
          />
        ) : (
          <>
            <Table caption="Mailing lists">
              <THead>
                <Th>Name</Th>
                <Th align="right">Members</Th>
                <Th align="right">Subscribed</Th>
                <Th align="right">Pending</Th>
                <Th align="right">Unsubscribed</Th>
                <Th align="right">Suppressed</Th>
                <Th>Created</Th>
                <Th align="right">Actions</Th>
              </THead>
              <TBody>
                {items.map((list) => (
                  <tr key={list.id} className="transition hover:bg-slate-50">
                    <Td>
                      <button
                        type="button"
                        onClick={() => navigate(`/lists/${list.id}`)}
                        className="text-left"
                      >
                        <span className="font-medium text-blue-700 underline-offset-2 hover:underline">
                          {list.name}
                        </span>
                        {list.description ? (
                          <span className="mt-0.5 block max-w-xs truncate text-xs text-slate-500">
                            {list.description}
                          </span>
                        ) : null}
                      </button>
                    </Td>
                    <Td align="right" className="font-medium tabular-nums text-slate-900">
                      {formatNumber(list.stats.total)}
                    </Td>
                    <Td align="right" className="tabular-nums text-emerald-600">
                      {formatNumber(list.stats.subscribed)}
                    </Td>
                    <Td align="right" className="tabular-nums text-amber-600">
                      {formatNumber(list.stats.pending)}
                    </Td>
                    <Td align="right" className="tabular-nums text-slate-500">
                      {formatNumber(list.stats.unsubscribed)}
                    </Td>
                    <Td align="right" className="tabular-nums text-red-600">
                      {formatNumber(list.stats.suppressed)}
                    </Td>
                    <Td className="whitespace-nowrap text-xs text-slate-500">
                      {formatDate(list.createdAt)}
                    </Td>
                    <Td align="right">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => navigate(`/lists/${list.id}`)}
                          aria-label={`Manage members of ${list.name}`}
                          title="Manage members"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                        >
                          <Icon name="users" className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setFormError(null);
                            setForm({
                              id: list.id,
                              name: list.name,
                              description: list.description ?? '',
                            });
                          }}
                          aria-label={`Edit ${list.name}`}
                          title="Edit list"
                          className="rounded p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-blue-600"
                        >
                          <Icon name="edit" className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleting(list)}
                          aria-label={`Delete ${list.name}`}
                          title="Delete list"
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
              total={lists.data?.total ?? 0}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        )}
      </Card>

      {/* Create / edit modal */}
      <Modal
        open={form !== null}
        title={form?.id ? 'Edit list' : 'Create list'}
        onClose={() => setForm(null)}
        size="md"
        closeOnBackdrop={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setForm(null)} disabled={busy}>
              Cancel
            </Button>
            <Button loading={busy} onClick={() => void save()}>
              {form?.id ? 'Save changes' : 'Create list'}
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
          <FormField label="List name" required>
            <Input
              value={form?.name ?? ''}
              onChange={(event) =>
                setForm((current) => (current ? { ...current, name: event.target.value } : current))
              }
              placeholder="Newsletter"
              autoFocus
            />
          </FormField>
          <FormField
            label="Description"
            hint="Optional — helps your team know what this list is for."
          >
            <Textarea
              rows={3}
              value={form?.description ?? ''}
              onChange={(event) =>
                setForm((current) =>
                  current ? { ...current, description: event.target.value } : current,
                )
              }
              placeholder="People who signed up for the monthly newsletter."
            />
          </FormField>
        </form>
      </Modal>

      {/* Delete confirm */}
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete “${deleting?.name ?? ''}”?`}
        message={
          <>
            The list will be removed and its members detached. Contacts themselves are{' '}
            <strong>not</strong> deleted — they stay in your account.
          </>
        }
        confirmLabel="Delete list"
        danger
        loading={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
