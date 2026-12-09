import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, errorMessage } from '../lib/api';
import { Modal } from '../components/Modal';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Select } from '../components/Input';
import { CheckboxRow } from '../components/Checkbox';
import { useToast } from '../components/Toast';
import type { Contact, ContactStatus, MailingList } from '../lib/types';

function splitTags(value: string): string[] {
  return value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .filter((tag, index, all) => all.indexOf(tag) === index);
}

export interface ContactFormModalProps {
  open: boolean;
  /** `null` creates a new contact. */
  contact: Contact | null;
  lists: MailingList[];
  onClose: () => void;
  onSaved: () => void;
}

export function ContactFormModal({
  open,
  contact,
  lists,
  onClose,
  onSaved,
}: ContactFormModalProps) {
  const toast = useToast();
  const isEdit = contact !== null;

  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [company, setCompany] = useState('');
  const [tags, setTags] = useState('');
  const [status, setStatus] = useState<ContactStatus>('pending');
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [consentSource, setConsentSource] = useState('manual');
  const [listIds, setListIds] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setFormError(null);
    setSubmitting(false);
    if (contact) {
      setEmail(contact.email);
      setFirstName(contact.firstName ?? '');
      setLastName(contact.lastName ?? '');
      setCompany(contact.company ?? '');
      setTags(contact.tags.join(', '));
      setStatus(contact.status);
      setConsentConfirmed(contact.status === 'subscribed');
      setConsentSource(contact.consentSource ?? 'manual');
      setListIds([]);
    } else {
      setEmail('');
      setFirstName('');
      setLastName('');
      setCompany('');
      setTags('');
      setStatus('pending');
      setConsentConfirmed(false);
      setConsentSource('manual');
      setListIds([]);
    }
  }, [open, contact]);

  const resubscribe = isEdit && status === 'subscribed' && contact?.status !== 'subscribed';

  const validate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    if (!isEdit && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      next.email = 'Enter a valid email address.';
    if (resubscribe && !consentConfirmed)
      next.consent = 'Consent confirmation is required to re-subscribe a contact.';
    return next;
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const validation = validate();
    setErrors(validation);
    setFormError(null);
    if (Object.keys(validation).length > 0) return;

    setSubmitting(true);
    try {
      if (!contact) {
        await api.post('/contacts', {
          email: email.trim(),
          firstName: firstName.trim() || null,
          lastName: lastName.trim() || null,
          company: company.trim() || null,
          tags: splitTags(tags),
          listIds,
          consent: { source: consentSource.trim() || 'manual', confirmed: consentConfirmed },
        });
        toast.success('Contact created', `${email.trim()} was added.`);
      } else {
        const body: Record<string, unknown> = {
          firstName: firstName.trim() || null,
          lastName: lastName.trim() || null,
          company: company.trim() || null,
          tags: splitTags(tags),
          status,
        };
        if (resubscribe) {
          body.consent = { source: consentSource.trim() || 'manual', confirmed: true };
        }
        await api.patch(`/contacts/${contact.id}`, body);
        toast.success('Contact updated', `${contact.email} was saved.`);
      }
      onSaved();
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'conflict') {
        const details = err.details as { suppressed?: boolean } | undefined;
        setFormError(
          details?.suppressed
            ? `${err.message} This address is suppressed and cannot be re-subscribed.`
            : err.message,
        );
      } else {
        setFormError(errorMessage(err, 'Could not save the contact.'));
      }
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      title={isEdit ? `Edit ${contact?.email ?? 'contact'}` : 'Add contact'}
      description={
        isEdit
          ? 'Update personal details, tags and status.'
          : 'Contacts without consent confirmation are created as “pending”.'
      }
      onClose={onClose}
      size="lg"
      closeOnBackdrop={!submitting}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form="contact-form" loading={submitting}>
            {isEdit ? 'Save changes' : 'Create contact'}
          </Button>
        </>
      }
    >
      <form id="contact-form" onSubmit={onSubmit} noValidate className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
          >
            {formError}
          </div>
        ) : null}

        <FormField label="Email address" error={errors.email} required>
          <Input
            type="email"
            value={email}
            readOnly={isEdit}
            disabled={isEdit}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="name@example.com"
            autoComplete="off"
          />
        </FormField>

        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="First name">
            <Input
              value={firstName}
              onChange={(event) => setFirstName(event.target.value)}
              placeholder="Ada"
            />
          </FormField>
          <FormField label="Last name">
            <Input
              value={lastName}
              onChange={(event) => setLastName(event.target.value)}
              placeholder="Lovelace"
            />
          </FormField>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Company">
            <Input
              value={company}
              onChange={(event) => setCompany(event.target.value)}
              placeholder="Acme Inc."
            />
          </FormField>
          <FormField
            label="Tags"
            hint="Comma separated, e.g. vip, newsletter"
            labelAction={
              <span className="text-xs text-slate-400">{splitTags(tags).length} tags</span>
            }
          >
            <Input
              value={tags}
              onChange={(event) => setTags(event.target.value)}
              placeholder="vip, newsletter"
            />
          </FormField>
        </div>

        {isEdit ? (
          <FormField
            label="Status"
            hint="Subscribing requires confirmed consent. Unsubscribing also suppresses the address."
          >
            <Select
              value={status}
              onChange={(event) => setStatus(event.target.value as ContactStatus)}
            >
              <option value="pending">Pending (not confirmed)</option>
              <option value="subscribed">Subscribed</option>
              <option value="unsubscribed">Unsubscribed</option>
              <option value="bounced">Bounced</option>
              <option value="complained">Complained</option>
            </Select>
          </FormField>
        ) : null}

        {resubscribe ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-800">
              Re-subscribing writes a new consent record.
            </p>
            <CheckboxRow
              id="contact-consent"
              label="I confirm this person gave explicit consent to receive email."
              checked={consentConfirmed}
              onChange={(event) => setConsentConfirmed(event.target.checked)}
              className="mt-2"
            />
            {errors.consent ? (
              <p role="alert" className="mt-1.5 text-xs font-medium text-red-600">
                {errors.consent}
              </p>
            ) : null}
            <div className="mt-2 max-w-xs">
              <FormField label="Consent source">
                <Input
                  value={consentSource}
                  onChange={(event) => setConsentSource(event.target.value)}
                  placeholder="web_form"
                />
              </FormField>
            </div>
          </div>
        ) : null}

        {!isEdit ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <CheckboxRow
              id="contact-consent-new"
              label="I confirm this contact consented to receive email from us."
              checked={consentConfirmed}
              onChange={(event) => setConsentConfirmed(event.target.checked)}
            />
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <FormField label="Consent source" hint="Where the opt-in happened.">
                <Input
                  value={consentSource}
                  onChange={(event) => setConsentSource(event.target.value)}
                  placeholder="web_form"
                />
              </FormField>
              <div className="text-xs leading-relaxed text-slate-500">
                {consentConfirmed ? (
                  <span className="mt-6 inline-block text-emerald-700">
                    The contact will be created as <strong>subscribed</strong>.
                  </span>
                ) : (
                  <span className="mt-6 inline-block">
                    Without consent the contact is created as <strong>pending</strong> and will not
                    receive campaigns.
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : null}

        {!isEdit && lists.length > 0 ? (
          <fieldset className="rounded-lg border border-slate-200 p-3">
            <legend className="px-1 text-sm font-medium text-slate-700">Add to lists</legend>
            <div className="mt-1 max-h-40 space-y-1.5 overflow-y-auto cm-scrollbar-thin">
              {lists.map((list) => (
                <CheckboxRow
                  key={list.id}
                  id={`contact-list-${list.id}`}
                  label={`${list.name} (${list.stats.total})`}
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
        ) : null}
      </form>
    </Modal>
  );
}
