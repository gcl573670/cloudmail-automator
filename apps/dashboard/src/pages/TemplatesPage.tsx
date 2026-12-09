import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData, useDebounced } from '../lib/hooks';
import { formatDate, formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { Input, Select } from '../components/Input';
import { FormField } from '../components/FormField';
import { Badge } from '../components/Badge';
import { Pagination } from '../components/Pagination';
import { EmptyState } from '../components/EmptyState';
import { Skeleton } from '../components/Spinner';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Paginated, Template } from '../lib/types';

export default function TemplatesPage() {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const [duplicating, setDuplicating] = useState<Template | null>(null);
  const [deleting, setDeleting] = useState<Template | null>(null);
  const [busy, setBusy] = useState(false);

  const debouncedSearch = useDebounced(search, 300);

  const templates = useAsyncData<Paginated<Template>>(
    () =>
      api.get<Paginated<Template>>('/templates', {
        query: { search: debouncedSearch, category, page, pageSize },
      }),
    [debouncedSearch, category, page, pageSize],
  );

  const items = templates.data?.items ?? [];
  const categories = [...new Set(items.map((item) => item.category).filter(Boolean))].sort();

  const duplicate = async () => {
    if (!duplicating) return;
    setBusy(true);
    try {
      await api.post(`/templates/${duplicating.id}/duplicate`);
      toast.success('Template duplicated', `A copy of “${duplicating.name}” was created.`);
      setDuplicating(null);
      templates.reload();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not duplicate the template.'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api.del(`/templates/${deleting.id}`);
      toast.success('Template deleted');
      setDeleting(null);
      templates.reload();
    } catch (err) {
      toast.error(
        errorMessage(err, 'Could not delete the template — a campaign may still be using it.'),
      );
      setDeleting(null);
    } finally {
      setBusy(false);
    }
  };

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
            aria-label="Search templates"
            placeholder="Search templates…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-9"
          />
        </div>
        <div className="w-48">
          <FormField label="Category">
            <Select
              value={category}
              onChange={(event) => {
                setCategory(event.target.value);
                setPage(1);
              }}
            >
              <option value="">All categories</option>
              {categories.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
        <Button
          icon={<Icon name="plus" className="h-4 w-4" />}
          onClick={() => navigate('/templates/new')}
          className="self-end"
        >
          New template
        </Button>
      </div>

      {templates.loading && !templates.data ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="rounded-xl border border-slate-200 bg-white p-5">
              <Skeleton lines={4} />
            </div>
          ))}
        </div>
      ) : templates.error && !templates.data ? (
        <div className="rounded-xl border border-slate-200 bg-white">
          <EmptyState
            icon="alert"
            title="Could not load templates"
            description={
              templates.error instanceof Error ? templates.error.message : 'Unexpected error.'
            }
            action={<Button onClick={templates.reload}>Try again</Button>}
          />
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white">
          <EmptyState
            icon="template"
            title={debouncedSearch || category ? 'No templates match' : 'No templates yet'}
            description={
              debouncedSearch || category
                ? 'Try a different search term or category.'
                : 'Templates are reusable email designs. Create one to use it in campaigns.'
            }
            action={
              <Button
                icon={<Icon name="plus" className="h-4 w-4" />}
                onClick={() => navigate('/templates/new')}
              >
                Create template
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((template) => (
              <Card
                key={template.id}
                className="flex flex-col"
                title={
                  <button
                    type="button"
                    onClick={() => navigate(`/templates/${template.id}`)}
                    className="text-left text-sm font-semibold text-slate-900 hover:text-blue-700"
                  >
                    {template.name}
                  </button>
                }
                description={template.description || undefined}
                actions={<Badge tone="indigo">{template.category || 'general'}</Badge>}
              >
                <div className="flex h-full flex-col gap-3">
                  <div className="rounded-lg bg-slate-50 p-3">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
                      Subject
                    </p>
                    <p className="mt-1 truncate text-sm text-slate-700" title={template.subject}>
                      {template.subject || '—'}
                    </p>
                  </div>

                  <dl className="grid grid-cols-2 gap-2 text-xs text-slate-500">
                    <div>
                      <dt className="text-slate-400">Variables</dt>
                      <dd className="font-medium text-slate-700">
                        {formatNumber(template.variables?.length ?? 0)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-400">Updated</dt>
                      <dd className="font-medium text-slate-700">
                        {formatDate(template.updatedAt)}
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-auto flex flex-wrap gap-2 border-t border-slate-100 pt-3">
                    <Button
                      size="sm"
                      onClick={() => navigate(`/templates/${template.id}`)}
                      icon={<Icon name="edit" className="h-3.5 w-3.5" />}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setDuplicating(template)}
                      icon={<Icon name="copy" className="h-3.5 w-3.5" />}
                    >
                      Duplicate
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setDeleting(template)}
                      aria-label={`Delete ${template.name}`}
                      icon={<Icon name="trash" className="h-3.5 w-3.5" />}
                    />
                  </div>
                </div>
              </Card>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white">
            <Pagination
              page={page}
              pageSize={pageSize}
              total={templates.data?.total ?? 0}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
              pageSizes={[12, 24, 48]}
            />
          </div>
        </>
      )}

      <ConfirmDialog
        open={duplicating !== null}
        title="Duplicate template?"
        message={
          <>
            A copy of <strong>{duplicating?.name}</strong> will be created so you can edit it
            without touching the original.
          </>
        }
        confirmLabel="Duplicate"
        loading={busy}
        onCancel={() => setDuplicating(null)}
        onConfirm={() => void duplicate()}
      />

      <ConfirmDialog
        open={deleting !== null}
        title="Delete template?"
        message={
          <>
            <strong>{deleting?.name}</strong> will be deleted permanently. If a campaign still
            references it the server will refuse with a clear error.
          </>
        }
        confirmLabel="Delete template"
        danger
        loading={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
