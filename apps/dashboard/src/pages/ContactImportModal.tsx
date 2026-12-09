import { useMemo, useState } from 'react';
import {
  IMPORT_FIELDS,
  autoMapColumns,
  parseCsvWithHeaders,
  previewImport,
  type ImportField,
  type ImportPreview,
  type ParsedCsv,
} from '../lib/csv';
import { api, errorMessage } from '../lib/api';
import { Modal } from '../components/Modal';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { Input, Select, Textarea } from '../components/Input';
import { CheckboxRow } from '../components/Checkbox';
import { Badge } from '../components/Badge';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toast';
import { formatNumber } from '../lib/format';
import type { ImportResult, MailingList } from '../lib/types';

type Step = 'upload' | 'map' | 'consent' | 'preview' | 'results';

const STEP_LABELS: { id: Step; label: string }[] = [
  { id: 'upload', label: 'Upload' },
  { id: 'map', label: 'Map columns' },
  { id: 'consent', label: 'Consent' },
  { id: 'preview', label: 'Preview' },
  { id: 'results', label: 'Results' },
];

export interface ContactImportModalProps {
  open: boolean;
  lists: MailingList[];
  onClose: () => void;
  onImported: () => void;
}

export function ContactImportModal({ open, lists, onClose, onImported }: ContactImportModalProps) {
  const toast = useToast();
  const [step, setStep] = useState<Step>('upload');
  const [rawCsv, setRawCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [columnMap, setColumnMap] = useState<Partial<Record<ImportField, string>>>({});
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [consentSource, setConsentSource] = useState('csv_import');
  const [listId, setListId] = useState('');
  const [updateExisting, setUpdateExisting] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setStep('upload');
    setRawCsv('');
    setFileName('');
    setParsed(null);
    setColumnMap({});
    setConsentConfirmed(false);
    setConsentSource('csv_import');
    setListId('');
    setUpdateExisting(false);
    setResult(null);
    setError(null);
    setBusy(false);
  };

  const close = () => {
    if (busy) return;
    const imported = Boolean(result);
    reset();
    onClose();
    if (imported) onImported();
  };

  const preview: ImportPreview | null = useMemo(() => {
    if (!parsed) return null;
    return previewImport(parsed, columnMap);
  }, [parsed, columnMap]);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (file.size > 5 * 1024 * 1024) {
      setError('The file is larger than the 5 MB limit.');
      return;
    }
    const text = await file.text();
    setRawCsv(text);
    setFileName(file.name);
  };

  const goToMap = () => {
    setError(null);
    if (!rawCsv.trim()) {
      setError('Paste CSV data or choose a file first.');
      return;
    }
    const next = parseCsvWithHeaders(rawCsv);
    if (next.headers.length === 0 || next.rows.length === 0) {
      setError('Could not find any rows. Make sure the first line contains column headers.');
      return;
    }
    setParsed(next);
    setColumnMap(autoMapColumns(next.headers));
    setStep('map');
  };

  const emailMapped = Boolean(columnMap.email);

  const goToConsent = () => {
    setError(null);
    if (!emailMapped) {
      setError('Map a column to “Email address” before continuing.');
      return;
    }
    setStep('consent');
  };

  const runImport = async () => {
    setError(null);
    if (!consentConfirmed) {
      setError('Confirm that these contacts gave consent before importing.');
      return;
    }
    setBusy(true);
    try {
      const data = await api.post<ImportResult>('/contacts/import', {
        listId: listId || null,
        csv: rawCsv,
        columnMap,
        consent: { source: consentSource.trim() || 'csv_import', confirmed: true },
        updateExisting,
      });
      setResult(data);
      setStep('results');
      toast.success('Import finished', `${formatNumber(data.imported)} contacts imported.`);
    } catch (err) {
      setError(errorMessage(err, 'The import failed. Please check the file and try again.'));
    } finally {
      setBusy(false);
    }
  };

  const stepIndex = STEP_LABELS.findIndex((entry) => entry.id === step);

  return (
    <Modal
      open={open}
      title="Import contacts from CSV"
      description="Upload or paste a CSV file, map its columns, confirm consent and import."
      onClose={close}
      size="lg"
      closeOnBackdrop={!busy}
      footer={
        step === 'results' ? (
          <Button onClick={close}>Done</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={close} disabled={busy}>
              Cancel
            </Button>
            {step === 'upload' ? (
              <Button onClick={goToMap}>Continue</Button>
            ) : step === 'map' ? (
              <Button onClick={goToConsent}>Continue</Button>
            ) : step === 'consent' ? (
              <Button onClick={() => setStep('preview')}>Preview import</Button>
            ) : (
              <Button onClick={() => void runImport()} loading={busy}>
                Import {preview ? formatNumber(preview.valid) : ''} contacts
              </Button>
            )}
          </>
        )
      }
    >
      {/* Stepper */}
      <ol className="mb-5 flex flex-wrap gap-2" aria-label="Import steps">
        {STEP_LABELS.map((entry, index) => {
          const active = entry.id === step;
          const done = index < stepIndex;
          return (
            <li
              key={entry.id}
              aria-current={active ? 'step' : undefined}
              className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
                active
                  ? 'bg-blue-600 text-white'
                  : done
                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200'
                    : 'bg-slate-100 text-slate-500'
              }`}
            >
              {done ? <Icon name="check" className="h-3.5 w-3.5" /> : <span>{index + 1}</span>}
              {entry.label}
            </li>
          );
        })}
      </ol>

      {error ? (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700"
        >
          {error}
        </div>
      ) : null}

      {step === 'upload' ? (
        <div className="space-y-4">
          <div>
            <label
              htmlFor="csv-file"
              className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center transition hover:border-blue-400 hover:bg-blue-50/40"
            >
              <Icon name="upload" className="h-6 w-6 text-slate-400" />
              <span className="text-sm font-medium text-slate-700">
                {fileName ? fileName : 'Choose a CSV file'}
              </span>
              <span className="text-xs text-slate-500">or paste the contents below · max 5 MB</span>
            </label>
            <input
              id="csv-file"
              type="file"
              accept=".csv,text/csv,text/plain"
              className="sr-only"
              onChange={(event) => void onFile(event.target.files?.[0])}
            />
          </div>

          <FormField
            label="CSV contents"
            hint="The first row must be the header row (email, first_name, …)."
          >
            <Textarea
              rows={8}
              className="font-mono text-xs"
              value={rawCsv}
              onChange={(event) => setRawCsv(event.target.value)}
              placeholder={'email,first_name,last_name,company\nada@example.com,Ada,Lovelace,Acme'}
            />
          </FormField>
        </div>
      ) : null}

      {step === 'map' && parsed ? (
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            Found <strong>{formatNumber(parsed.rows.length)}</strong> rows with{' '}
            <strong>{parsed.headers.length}</strong> columns. Match your columns to the fields below
            — <strong>Email address</strong> is required.
          </p>

          <div className="grid gap-3 sm:grid-cols-2">
            {IMPORT_FIELDS.map(({ field, label, required }) => (
              <FormField key={field} label={label} required={required}>
                <Select
                  value={columnMap[field] ?? ''}
                  onChange={(event) =>
                    setColumnMap((current) => {
                      const next = { ...current };
                      if (event.target.value) next[field] = event.target.value;
                      else delete next[field];
                      return next;
                    })
                  }
                >
                  <option value="">— not mapped —</option>
                  {parsed.headers.map((header) => (
                    <option key={header} value={header}>
                      {header}
                    </option>
                  ))}
                </Select>
              </FormField>
            ))}
          </div>

          <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
            <p className="font-medium text-slate-700">Detected header row</p>
            <p className="mt-1 font-mono">{parsed.headers.join(', ')}</p>
            <p className="mt-2">
              First data row:{' '}
              <span className="font-mono">{parsed.rawRows[0]?.join(', ') ?? '—'}</span>
            </p>
          </div>
        </div>
      ) : null}

      {step === 'consent' ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-900">Consent confirmation required</p>
            <p className="mt-1 text-xs leading-relaxed text-amber-800">
              Only import people who have explicitly opted in to receive email from you. Suppressed
              addresses are never re-subscribed.
            </p>
            <CheckboxRow
              id="import-consent"
              className="mt-3"
              label="I confirm every row in this file gave consent to receive email."
              checked={consentConfirmed}
              onChange={(event) => setConsentConfirmed(event.target.checked)}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Consent source" hint="Stored with each imported contact.">
              <Input
                value={consentSource}
                onChange={(event) => setConsentSource(event.target.value)}
                placeholder="csv_import"
              />
            </FormField>
            <FormField label="Add to list" hint="Optional — import without a list if blank.">
              <Select value={listId} onChange={(event) => setListId(event.target.value)}>
                <option value="">No list</option>
                {lists.map((list) => (
                  <option key={list.id} value={list.id}>
                    {list.name} ({list.stats.total})
                  </option>
                ))}
              </Select>
            </FormField>
          </div>

          <CheckboxRow
            id="import-update"
            label="Update existing contacts with the values from this file"
            description="Otherwise rows that already exist are counted as duplicates."
            checked={updateExisting}
            onChange={(event) => setUpdateExisting(event.target.checked)}
          />
        </div>
      ) : null}

      {step === 'preview' && preview ? (
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            This is what the server will receive. Nothing has been imported yet.
          </p>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Rows in file</dt>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">
                {formatNumber(preview.total)}
              </dd>
            </div>
            <div className="rounded-lg bg-emerald-50 p-3">
              <dt className="text-xs text-emerald-700">Ready to import</dt>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums text-emerald-700">
                {formatNumber(preview.valid)}
              </dd>
            </div>
            <div className="rounded-lg bg-amber-50 p-3">
              <dt className="text-xs text-amber-700">Duplicates in file</dt>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums text-amber-700">
                {formatNumber(preview.duplicatesInFile)}
              </dd>
            </div>
            <div className="rounded-lg bg-red-50 p-3">
              <dt className="text-xs text-red-700">Invalid / blank</dt>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums text-red-700">
                {formatNumber(preview.invalid)}
              </dd>
            </div>
          </dl>

          {preview.sampleInvalid.length > 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <p className="text-sm font-medium text-amber-900">Sample of problem rows</p>
              <ul className="mt-1.5 space-y-0.5 text-xs text-amber-800">
                {preview.sampleInvalid.map((row) => (
                  <li key={`${row.line}-${row.email}`}>
                    Line {row.line}: <span className="font-mono">{row.email}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <ul className="space-y-1 text-xs text-slate-500">
            <li>Target list: {lists.find((list) => list.id === listId)?.name ?? 'none'}</li>
            <li>
              Existing contacts: {updateExisting ? 'will be updated' : 'counted as duplicates'}
            </li>
            <li>
              Consent: confirmed via{' '}
              <span className="font-mono">{consentSource || 'csv_import'}</span>
            </li>
          </ul>
        </div>
      ) : null}

      {step === 'results' && result ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
            <Icon name="check" className="h-4 w-4" />
            <span>
              Import finished — <strong>{formatNumber(result.imported)}</strong> new contacts added.
            </span>
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: 'Imported', value: result.imported },
              { label: 'Updated', value: result.updated },
              { label: 'Subscribed', value: result.subscribed },
              { label: 'Pending', value: result.pending },
              { label: 'Duplicates', value: result.duplicates },
              { label: 'Suppressed', value: result.suppressed },
              { label: 'Invalid', value: result.invalid },
              { label: 'Total rows', value: result.total },
            ].map((entry) => (
              <div key={entry.label} className="rounded-lg bg-slate-50 p-3">
                <dt className="text-xs text-slate-500">{entry.label}</dt>
                <dd className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">
                  {formatNumber(entry.value)}
                </dd>
              </div>
            ))}
          </dl>

          {result.errors.length > 0 ? (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium text-red-800">
                  {result.errors.length} row{result.errors.length === 1 ? '' : 's'} could not be
                  imported
                </p>
                <Badge tone="red">{result.errors.length}</Badge>
              </div>
              <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-xs text-red-700 cm-scrollbar-thin">
                {result.errors.slice(0, 100).map((row, index) => (
                  <li key={`${row.line}-${index}`}>
                    Line {row.line}: <span className="font-mono">{row.email}</span> — {row.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
