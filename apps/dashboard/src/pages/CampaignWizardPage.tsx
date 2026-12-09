import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { useAsyncData } from '../lib/hooks';
import { formatNumber } from '../lib/format';
import { navigate } from '../lib/router';
import { useApp } from '../lib/app-context';
import { Card } from '../components/Card';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Textarea } from '../components/Input';
import { CheckboxRow } from '../components/Checkbox';
import { Badge } from '../components/Badge';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock } from '../components/Spinner';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import type { Campaign, CampaignPurpose, MailingList, Paginated, Template } from '../lib/types';

const STEPS = ['Details', 'Template', 'Lists', 'Sender', 'Review'] as const;

const PURPOSE_OPTIONS: { value: CampaignPurpose; title: string; detail: string }[] = [
  {
    value: 'marketing',
    title: 'Marketing / newsletter',
    detail:
      'Bulk promotional sends. Routed only through providers that accept bulk marketing email — never Microsoft 365.',
  },
  {
    value: 'transactional',
    title: 'Transactional / business notification',
    detail:
      'Receipts, account notices and correspondence to people who expect them. May use Microsoft 365 when connected.',
  },
];

function generateKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function CampaignWizardPage() {
  const toast = useToast();
  const { settings } = useApp();
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [subject, setSubject] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [listIds, setListIds] = useState<string[]>([]);
  const [senderName, setSenderName] = useState('');
  const [senderEmail, setSenderEmail] = useState('');
  const [replyTo, setReplyTo] = useState('');
  const [purpose, setPurpose] = useState<CampaignPurpose>('marketing');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey] = useState(generateKey);

  useEffect(() => {
    if (settings && !senderName && !senderEmail) {
      setSenderName(settings.defaultSenderName);
      setSenderEmail(settings.defaultSenderEmail);
      setReplyTo(settings.replyTo);
    }
  }, [settings, senderName, senderEmail]);

  const templates = useAsyncData<Paginated<Template>>(
    () => api.get<Paginated<Template>>('/templates', { query: { page: 1, pageSize: 50 } }),
    [],
  );
  const lists = useAsyncData<Paginated<MailingList>>(
    () => api.get<Paginated<MailingList>>('/lists', { query: { page: 1, pageSize: 200 } }),
    [],
  );

  const templateItems = templates.data?.items ?? [];
  const listItems = lists.data?.items ?? [];
  const selectedTemplate = templateItems.find((item) => item.id === templateId) ?? null;
  const selectedLists = listItems.filter((list) => listIds.includes(list.id));

  const stepValid = useMemo(() => {
    switch (step) {
      case 0:
        return name.trim().length > 0 && subject.trim().length > 0;
      case 1:
        return templateId !== '';
      case 2:
        return listIds.length > 0;
      case 3:
        return (
          senderName.trim().length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail.trim())
        );
      default:
        return true;
    }
  }, [step, name, subject, templateId, listIds, senderName, senderEmail]);

  const next = () => {
    setError(null);
    if (!stepValid) {
      setError('Complete this step before continuing.');
      return;
    }
    setStep((current) => Math.min(current + 1, STEPS.length - 1));
  };

  const back = () => {
    setError(null);
    setStep((current) => Math.max(current - 1, 0));
  };

  const create = async () => {
    setError(null);
    setSubmitting(true);
    try {
      const payload = await api.post<{ campaign?: Campaign }>('/campaigns', {
        name: name.trim(),
        subject: subject.trim(),
        templateId,
        listIds,
        senderName: senderName.trim(),
        senderEmail: senderEmail.trim(),
        replyTo: replyTo.trim() || null,
        purpose,
        idempotencyKey,
      });
      toast.success('Campaign created', 'It was saved as a draft — review it before sending.');
      navigate(payload.campaign ? `/campaigns/${payload.campaign.id}` : '/campaigns');
    } catch (err) {
      setError(errorMessage(err, 'Could not create the campaign.'));
      setSubmitting(false);
    }
  };

  const isLoadingLists = lists.loading && !lists.data;
  const isLoadingTemplates = templates.loading && !templates.data;

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {/* Stepper */}
      <ol className="flex flex-wrap gap-2" aria-label="Campaign creation steps">
        {STEPS.map((label, index) => {
          const active = index === step;
          const done = index < step;
          return (
            <li key={label}>
              <button
                type="button"
                onClick={() => {
                  if (index < step) {
                    setError(null);
                    setStep(index);
                  }
                }}
                disabled={index > step}
                aria-current={active ? 'step' : undefined}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'bg-blue-600 text-white'
                    : done
                      ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200'
                      : 'bg-slate-100 text-slate-500 disabled:cursor-not-allowed'
                } ${index > step ? 'opacity-60' : ''}`}
              >
                {done ? <Icon name="check" className="h-3.5 w-3.5" /> : <span>{index + 1}</span>}
                {label}
              </button>
            </li>
          );
        })}
      </ol>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      <Card
        title={`Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`}
        description={
          step === 0
            ? 'Give the campaign a name and a subject line.'
            : step === 1
              ? 'Pick the template that will be sent.'
              : step === 2
                ? 'Choose which lists receive this campaign.'
                : step === 3
                  ? 'Set the from name and address.'
                  : 'Review everything, then create the draft.'
        }
      >
        {step === 0 ? (
          <div className="space-y-4">
            <FormField label="Campaign name" required hint="Only visible to your team.">
              <Input
                value={name}
                autoFocus
                onChange={(event) => setName(event.target.value)}
                placeholder="December promo"
              />
            </FormField>
            <FormField
              label="Subject line"
              required
              hint="Variables such as {{first_name}} are filled in per contact."
            >
              <Textarea
                rows={2}
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                placeholder="Hi {{first_name}}, our December offer is here"
              />
            </FormField>
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-slate-700">
                What is this campaign for?
              </legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {PURPOSE_OPTIONS.map((option) => (
                  <label
                    key={option.value}
                    className={`cursor-pointer rounded-lg border p-3.5 transition ${
                      purpose === option.value
                        ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="purpose"
                      value={option.value}
                      checked={purpose === option.value}
                      onChange={() => setPurpose(option.value)}
                      className="sr-only"
                    />
                    <span className="block text-sm font-medium text-slate-900">{option.title}</span>
                    <span className="mt-1 block text-xs leading-relaxed text-slate-500">
                      {option.detail}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
        ) : null}

        {step === 1 ? (
          isLoadingTemplates ? (
            <LoadingBlock label="Loading templates…" />
          ) : templateItems.length === 0 ? (
            <EmptyState
              compact
              icon="template"
              title="No templates yet"
              description="Create a template first — campaigns send template content."
              action={<Button onClick={() => navigate('/templates/new')}>Create template</Button>}
            />
          ) : (
            <fieldset>
              <legend className="sr-only">Choose a template</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {templateItems.map((template) => (
                  <label
                    key={template.id}
                    className={`cursor-pointer rounded-lg border p-3.5 transition ${
                      templateId === template.id
                        ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <input
                      type="radio"
                      name="template"
                      value={template.id}
                      checked={templateId === template.id}
                      onChange={() => setTemplateId(template.id)}
                      className="sr-only"
                    />
                    <span className="flex items-start justify-between gap-2">
                      <span className="text-sm font-medium text-slate-900">{template.name}</span>
                      <Badge tone="indigo">{template.category || 'general'}</Badge>
                    </span>
                    <span className="mt-1.5 block truncate text-xs text-slate-500">
                      {template.subject}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )
        ) : null}

        {step === 2 ? (
          isLoadingLists ? (
            <LoadingBlock label="Loading lists…" />
          ) : listItems.length === 0 ? (
            <EmptyState
              compact
              icon="list"
              title="No lists yet"
              description="Create a list and add contacts before sending."
              action={<Button onClick={() => navigate('/lists')}>Go to lists</Button>}
            />
          ) : (
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-slate-700">
                Select at least one list
              </legend>
              <div className="space-y-2">
                {listItems.map((list) => (
                  <CheckboxRow
                    key={list.id}
                    id={`wizard-list-${list.id}`}
                    label={
                      <span>
                        <span className="font-medium">{list.name}</span>{' '}
                        <span className="text-xs text-slate-500">
                          {formatNumber(list.stats.total)} members ·{' '}
                          {formatNumber(list.stats.subscribed)} subscribed
                        </span>
                      </span>
                    }
                    description={list.description ?? undefined}
                    checked={listIds.includes(list.id)}
                    onChange={(event) =>
                      setListIds((current) =>
                        event.target.checked
                          ? [...current, list.id]
                          : current.filter((id) => id !== list.id),
                      )
                    }
                  />
                ))}
              </div>
            </fieldset>
          )
        ) : null}

        {step === 3 ? (
          <div className="space-y-4">
            <div className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2.5 text-xs text-blue-800">
              These values are pre-filled from your default sender in Settings.
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Sender name" required>
                <Input
                  value={senderName}
                  onChange={(event) => setSenderName(event.target.value)}
                  placeholder="Acme"
                />
              </FormField>
              <FormField label="Sender email" required hint="Must be a verified sender identity.">
                <Input
                  type="email"
                  value={senderEmail}
                  onChange={(event) => setSenderEmail(event.target.value)}
                  placeholder="news@acme.example"
                />
              </FormField>
            </div>
            <FormField label="Reply-to address" hint="Optional — where replies go.">
              <Input
                type="email"
                value={replyTo}
                onChange={(event) => setReplyTo(event.target.value)}
                placeholder="support@acme.example"
              />
            </FormField>
          </div>
        ) : null}

        {step === 4 ? (
          <dl className="divide-y divide-slate-100 text-sm">
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">Name</dt>
              <dd className="text-right font-medium text-slate-900">{name}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">Subject</dt>
              <dd className="max-w-xs text-right text-slate-900">{subject}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">Template</dt>
              <dd className="text-right font-medium text-slate-900">
                {selectedTemplate?.name ?? templateId}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">Lists</dt>
              <dd className="text-right text-slate-900">
                {selectedLists.map((list) => list.name).join(', ')}
                <span className="mt-1 block text-xs text-slate-500">
                  {formatNumber(
                    selectedLists.reduce((sum, list) => sum + list.stats.subscribed, 0),
                  )}{' '}
                  subscribed recipients (approx.)
                </span>
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">Purpose</dt>
              <dd className="text-right font-medium text-slate-900">
                {purpose === 'marketing' ? 'Marketing / newsletter' : 'Transactional'}
                <span className="mt-1 block text-xs font-normal text-slate-500">
                  {purpose === 'marketing'
                    ? 'Never routed through Microsoft 365'
                    : 'May use Microsoft 365 when connected'}
                </span>
              </dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-3">
              <dt className="text-slate-500">From</dt>
              <dd className="text-right font-medium text-slate-900">
                {senderName} &lt;{senderEmail}&gt;
                {replyTo ? (
                  <span className="block text-xs font-normal text-slate-500">
                    Reply-to: {replyTo}
                  </span>
                ) : null}
              </dd>
            </div>
          </dl>
        ) : null}
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="ghost"
          onClick={() => navigate('/campaigns')}
          icon={<Icon name="close" className="h-4 w-4" />}
        >
          Cancel
        </Button>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={back} disabled={step === 0 || submitting}>
            Back
          </Button>
          {step < STEPS.length - 1 ? (
            <Button onClick={next} disabled={!stepValid}>
              Continue
            </Button>
          ) : (
            <Button
              loading={submitting}
              onClick={() => void create()}
              icon={<Icon name="check" className="h-4 w-4" />}
            >
              Create draft
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
