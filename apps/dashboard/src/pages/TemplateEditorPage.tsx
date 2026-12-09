import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api, errorMessage } from '../lib/api';
import { formatBytes } from '../lib/format';
import { navigate } from '../lib/router';
import { usePageTitle } from '../components/Layout';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Select, Textarea } from '../components/Input';
import { Badge } from '../components/Badge';
import { LoadingBlock } from '../components/Spinner';
import { EmptyState } from '../components/EmptyState';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { PreviewResult, Template, ValidationResult } from '../lib/types';

const DEFAULT_HTML = `<!doctype html>
<html>
  <body style="font-family: Arial, Helvetica, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px; margin: 0 auto; padding: 24px;">
    <h1 style="font-size: 22px;">Hello {{first_name}},</h1>
    <p>Write your message here.</p>
    <p>
      <a href="{{unsubscribe_url}}" style="color: #6b7280; font-size: 12px;">Unsubscribe from this list</a>
    </p>
  </body>
</html>`;

const SAMPLE_DATA: Record<string, string> = {
  first_name: 'Ada',
  last_name: 'Lovelace',
  email: 'ada@example.com',
  company: 'Acme Inc.',
  list_name: 'Newsletter',
  campaign_name: 'December promo',
  unsubscribe_url: 'https://example.com/u/sample-token',
};

const VARIABLES = [
  'first_name',
  'last_name',
  'email',
  'company',
  'list_name',
  'campaign_name',
  'unsubscribe_url',
];

function extractTemplate(payload: unknown): Template | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.template && typeof record.template === 'object') {
    return record.template as Template;
  }
  if (typeof record.id === 'string' && typeof record.html === 'string') {
    return record as unknown as Template;
  }
  return null;
}

export interface TemplateEditorPageProps {
  /** `null` creates a new template. */
  templateId: string | null;
}

export default function TemplateEditorPage({ templateId }: TemplateEditorPageProps) {
  const toast = useToast();
  const isNew = templateId === null;

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('newsletter');
  const [subject, setSubject] = useState('');
  const [html, setHtml] = useState(DEFAULT_HTML);
  const [text, setText] = useState('');

  const [loading, setLoading] = useState(!isNew);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [validation, setValidation] = useState<ValidationResult | null>(null);
  const [validating, setValidating] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [showText, setShowText] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const htmlRef = useRef<HTMLTextAreaElement>(null);
  const previewToken = useRef(0);

  usePageTitle(isNew ? 'New template' : loading ? 'Template' : name || 'Template');

  // Load an existing template
  useEffect(() => {
    if (isNew) {
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    api
      .get<unknown>(`/templates/${templateId}`)
      .then((payload) => {
        if (cancelled) return;
        const template = extractTemplate(payload);
        if (!template) {
          setLoadError('The server returned an unexpected response for this template.');
          return;
        }
        setName(template.name);
        setDescription(template.description ?? '');
        setCategory(template.category ?? 'newsletter');
        setSubject(template.subject ?? '');
        setHtml(template.html ?? '');
        setText(template.text ?? '');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(
          err instanceof Error ? err.message : 'Could not load this template. It may be deleted.',
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [templateId, isNew]);

  // Live preview (debounced, latest request wins)
  const runPreview = useCallback(async () => {
    const token = ++previewToken.current;
    setPreviewing(true);
    try {
      const data = await api.post<PreviewResult>('/templates/preview', {
        subject,
        html,
        text: text || undefined,
        data: SAMPLE_DATA,
      });
      if (previewToken.current !== token) return;
      setPreview(data);
      setPreviewError(null);
    } catch (err) {
      if (previewToken.current !== token) return;
      setPreviewError(errorMessage(err, 'Preview failed.'));
    } finally {
      if (previewToken.current === token) setPreviewing(false);
    }
  }, [subject, html, text]);

  useEffect(() => {
    if (loading || loadError) return;
    const timer = setTimeout(() => void runPreview(), 700);
    return () => clearTimeout(timer);
  }, [runPreview, loading, loadError]);

  const validate = async () => {
    setValidating(true);
    try {
      const data = await api.post<ValidationResult>('/templates/validate', {
        subject,
        html,
        text: text || undefined,
      });
      setValidation(data);
      if (data.valid && data.warnings.length === 0) {
        toast.success('Template looks good', 'No errors or warnings found.');
      } else if (data.valid) {
        toast.warning('Valid with warnings', `${data.warnings.length} warning(s) to review.`);
      } else {
        toast.error('Template has errors', `${data.errors.length} problem(s) must be fixed.`);
      }
    } catch (err) {
      toast.error(errorMessage(err, 'Validation failed.'));
    } finally {
      setValidating(false);
    }
  };

  const save = async () => {
    setFormError(null);
    if (!name.trim()) {
      setFormError('Give the template a name.');
      return;
    }
    if (!subject.trim()) {
      setFormError('A subject line is required.');
      return;
    }
    setSaving(true);
    const body = {
      name: name.trim(),
      description: description.trim(),
      category: category.trim() || 'newsletter',
      subject: subject.trim(),
      html,
      text: text || undefined,
    };
    try {
      if (isNew) {
        const payload = await api.post<{ template?: Template }>('/templates', body);
        toast.success('Template created');
        navigate(payload.template ? `/templates/${payload.template.id}` : '/templates');
      } else {
        await api.patch(`/templates/${templateId}`, body);
        toast.success('Template saved');
        setValidation(null);
      }
    } catch (err) {
      setFormError(errorMessage(err, 'Could not save the template.'));
      setSaving(false);
    }
  };

  const duplicate = async () => {
    setSaving(true);
    try {
      const payload = await api.post<{ template?: Template }>(`/templates/${templateId}/duplicate`);
      toast.success('Template duplicated');
      navigate(payload.template ? `/templates/${payload.template.id}` : '/templates');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not duplicate the template.'));
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    try {
      await api.del(`/templates/${templateId}`);
      toast.success('Template deleted');
      navigate('/templates');
    } catch (err) {
      toast.error(
        errorMessage(err, 'Could not delete the template — a campaign may still use it.'),
      );
      setDeleting(false);
      setSaving(false);
    }
  };

  const insertVariable = (variable: string) => {
    const token = `{{${variable}}}`;
    const el = htmlRef.current;
    if (!el) {
      setHtml((current) => current + token);
      return;
    }
    const start = el.selectionStart ?? html.length;
    const end = el.selectionEnd ?? html.length;
    const next = html.slice(0, start) + token + html.slice(end);
    setHtml(next);
    window.setTimeout(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = start + token.length;
    }, 0);
  };

  const onTab = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    const el = event.currentTarget;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    const next = html.slice(0, start) + '  ' + html.slice(end);
    setHtml(next);
    window.setTimeout(() => {
      el.selectionStart = el.selectionEnd = start + 2;
    }, 0);
  };

  if (loading) {
    return (
      <Card>
        <LoadingBlock label="Loading template…" />
      </Card>
    );
  }

  if (loadError) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white">
        <EmptyState
          icon="alert"
          title="Could not open this template"
          description={loadError}
          action={
            <>
              <Button onClick={() => navigate('/templates')}>Back to templates</Button>
              <Button variant="secondary" onClick={() => window.location.reload()}>
                Reload
              </Button>
            </>
          }
        />
      </div>
    );
  }

  const errorCount = validation?.errors.length ?? 0;
  const warningCount = validation?.warnings.length ?? 0;

  return (
    <div className="space-y-4">
      {/* Header actions */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          icon={<Icon name="chevronLeft" className="h-4 w-4" />}
          onClick={() => navigate('/templates')}
        >
          Templates
        </Button>
        <div className="ml-auto flex flex-wrap gap-2">
          {!isNew ? (
            <Button
              variant="secondary"
              loading={saving}
              icon={<Icon name="copy" className="h-4 w-4" />}
              onClick={() => void duplicate()}
            >
              Duplicate
            </Button>
          ) : null}
          {!isNew ? (
            <Button
              variant="danger"
              icon={<Icon name="trash" className="h-4 w-4" />}
              onClick={() => setDeleting(true)}
            >
              Delete
            </Button>
          ) : null}
          <Button
            variant="secondary"
            loading={validating}
            icon={<Icon name="shield" className="h-4 w-4" />}
            onClick={() => void validate()}
          >
            Validate
          </Button>
          <Button
            loading={saving}
            icon={<Icon name="check" className="h-4 w-4" />}
            onClick={() => void save()}
          >
            {isNew ? 'Create template' : 'Save changes'}
          </Button>
        </div>
      </div>

      {formError ? (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
        >
          {formError}
        </div>
      ) : null}

      <div className="grid gap-5 xl:grid-cols-2">
        {/* ---------- Editor ---------- */}
        <div className="space-y-4">
          <Card title="Template details">
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <FormField label="Template name" required>
                  <Input
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="Monthly newsletter"
                  />
                </FormField>
                <FormField label="Category">
                  <Select value={category} onChange={(event) => setCategory(event.target.value)}>
                    <option value="newsletter">Newsletter</option>
                    <option value="promotional">Promotional</option>
                    <option value="transactional">Transactional</option>
                    <option value="onboarding">Onboarding</option>
                    <option value="announcement">Announcement</option>
                    <option value="other">Other</option>
                  </Select>
                </FormField>
              </div>
              <FormField
                label="Subject line"
                required
                hint="Variables like {{first_name}} work here too."
              >
                <Input
                  value={subject}
                  onChange={(event) => setSubject(event.target.value)}
                  placeholder="Hello {{first_name}}"
                />
              </FormField>
              <FormField label="Description" hint="Optional internal note.">
                <Input
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Used for the monthly product update."
                />
              </FormField>
            </div>
          </Card>

          <Card
            title="HTML source"
            description="Tab inserts two spaces. Use the variable chips below to insert placeholders."
            actions={
              <span className="text-xs text-slate-400">{formatBytes(new Blob([html]).size)}</span>
            }
          >
            <Textarea
              ref={htmlRef}
              rows={18}
              spellCheck={false}
              aria-label="HTML source"
              className="font-mono text-xs leading-relaxed"
              value={html}
              onChange={(event) => setHtml(event.target.value)}
              onKeyDown={onTab}
            />
            <div className="mt-3 flex flex-wrap gap-1.5">
              {VARIABLES.map((variable) => (
                <button
                  key={variable}
                  type="button"
                  onClick={() => insertVariable(variable)}
                  className="rounded-md bg-slate-100 px-2 py-1 font-mono text-[11px] text-slate-600 transition hover:bg-blue-50 hover:text-blue-700"
                  title={`Insert {{${variable}}}`}
                >
                  {`{{${variable}}}`}
                </button>
              ))}
            </div>
          </Card>

          <Card
            title="Plain text version"
            description="Optional fallback for mail clients that do not render HTML."
          >
            <Textarea
              rows={8}
              aria-label="Plain text version"
              className="font-mono text-xs"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={
                'Hi {{first_name}},\n\nWrite your message here.\n\nUnsubscribe: {{unsubscribe_url}}'
              }
            />
          </Card>
        </div>

        {/* ---------- Preview / validation ---------- */}
        <div className="space-y-4 xl:sticky xl:top-20 xl:self-start">
          <Card
            title="Live preview"
            description="Rendered with sample data (Ada Lovelace)."
            actions={
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  loading={previewing}
                  onClick={() => void runPreview()}
                  aria-label="Refresh preview"
                  icon={<Icon name="refresh" className="h-4 w-4" />}
                />
                <div className="flex overflow-hidden rounded-lg border border-slate-200">
                  <button
                    type="button"
                    onClick={() => setShowText(false)}
                    aria-pressed={!showText}
                    className={`px-2.5 py-1 text-xs transition ${!showText ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}
                  >
                    HTML
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowText(true)}
                    aria-pressed={showText}
                    className={`px-2.5 py-1 text-xs transition ${showText ? 'bg-blue-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`}
                  >
                    Text
                  </button>
                </div>
              </div>
            }
          >
            {previewError ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
                {previewError}
              </div>
            ) : null}

            {showText ? (
              <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-700 cm-scrollbar-thin">
                {preview?.text || text || 'No plain text version yet.'}
              </pre>
            ) : (
              <iframe
                title="Template preview"
                srcDoc={preview?.html ?? html}
                sandbox=""
                className="h-[520px] w-full rounded-lg border border-slate-200 bg-white"
              />
            )}

            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Subject: </span>
              <span className="font-medium text-slate-700">
                {preview?.subject || subject || '—'}
              </span>
              {preview?.truncated ? <Badge tone="amber">preview truncated</Badge> : null}
              {preview && preview.missingVariables.length > 0 ? (
                <Badge tone="amber" icon="alert">
                  missing: {preview.missingVariables.join(', ')}
                </Badge>
              ) : null}
            </div>
          </Card>

          <Card
            title="Validation"
            description="Checks unsubscribe links, tags, size and variables."
            actions={
              <Button
                size="sm"
                variant="secondary"
                loading={validating}
                onClick={() => void validate()}
              >
                Run check
              </Button>
            }
          >
            {!validation ? (
              <p className="text-sm text-slate-500">
                Run validation to check this template before using it in a campaign.
              </p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    tone={validation.valid ? 'green' : 'red'}
                    icon={validation.valid ? 'check' : 'alert'}
                  >
                    {validation.valid
                      ? 'Valid'
                      : `${errorCount} error${errorCount === 1 ? '' : 's'}`}
                  </Badge>
                  {warningCount > 0 ? (
                    <Badge tone="amber" icon="alert">
                      {warningCount} warning{warningCount === 1 ? '' : 's'}
                    </Badge>
                  ) : null}
                  {validation.variables.length > 0 ? (
                    <Badge tone="blue">{validation.variables.length} variables</Badge>
                  ) : null}
                </div>

                {validation.errors.length > 0 ? (
                  <ul className="space-y-2">
                    {validation.errors.map((issue, index) => (
                      <li
                        key={`${issue.code}-${index}`}
                        className="rounded-lg border border-red-200 bg-red-50 px-3 py-2"
                      >
                        <p className="text-sm font-medium text-red-800">{issue.message}</p>
                        <p className="mt-0.5 text-xs text-red-500">
                          {issue.code} · {issue.location}
                        </p>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {validation.warnings.length > 0 ? (
                  <ul className="space-y-2">
                    {validation.warnings.map((issue, index) => (
                      <li
                        key={`${issue.code}-${index}`}
                        className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2"
                      >
                        <p className="text-sm font-medium text-amber-800">{issue.message}</p>
                        <p className="mt-0.5 text-xs text-amber-600">
                          {issue.code} · {issue.location}
                        </p>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {validation.valid && warningCount === 0 ? (
                  <p className="text-sm text-emerald-700">
                    Everything checks out — this template is ready for campaigns.
                  </p>
                ) : null}
              </div>
            )}
          </Card>

          <Card title="Variable cheatsheet" description="Click to insert into the HTML source.">
            <ul className="space-y-1.5">
              {[
                { key: 'first_name', note: 'Contact first name' },
                { key: 'last_name', note: 'Contact last name' },
                { key: 'email', note: 'Contact email address' },
                { key: 'company', note: 'Contact company' },
                { key: 'list_name', note: 'Name of the target list' },
                { key: 'campaign_name', note: 'Name of the sending campaign' },
                { key: 'unsubscribe_url', note: 'Required for marketing email' },
              ].map((entry) => (
                <li key={entry.key} className="flex items-center justify-between gap-2">
                  <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700">
                    {`{{${entry.key}}}`}
                  </code>
                  <span className="flex items-center gap-2 text-xs text-slate-500">
                    {entry.note}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => insertVariable(entry.key)}
                      aria-label={`Insert ${entry.key} into the HTML source`}
                    >
                      Insert
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-slate-400">
              Any key in a contact’s <code className="font-mono">customFields</code> works as well.
            </p>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={deleting}
        title="Delete this template?"
        message={
          <>
            <strong>{name}</strong> will be deleted permanently. Campaigns that still reference it
            will block deletion with a clear error.
          </>
        }
        confirmLabel="Delete template"
        danger
        loading={saving}
        onCancel={() => setDeleting(false)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
