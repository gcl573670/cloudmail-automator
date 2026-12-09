/** Small dependency-free CSV helpers used by the contacts import wizard. */

export type CsvRow = string[];

/**
 * Parse CSV text into rows. Handles quoted fields, escaped quotes (`""`),
 * commas and newlines inside quotes, and CRLF/LF line endings.
 */
export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  const pushField = () => {
    row.push(field);
    field = '';
  };
  const pushRow = () => {
    pushField();
    // Skip fully empty lines
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const char = text[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (char === ',') {
      pushField();
      i += 1;
      continue;
    }
    if (char === '\r') {
      i += 1;
      continue;
    }
    if (char === '\n') {
      pushRow();
      i += 1;
      continue;
    }
    field += char;
    i += 1;
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows;
}

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
  /** Original rows (excluding the header), kept in file order. */
  rawRows: CsvRow[];
  lineNumbers: number[];
}

export function parseCsvWithHeaders(text: string): ParsedCsv {
  const rows = parseCsv(text);
  const headerRow = rows[0] ?? [];
  const headers = headerRow.map((h) => h.trim());
  const dataRows = rows.slice(1);
  const objects: Record<string, string>[] = [];
  const lineNumbers: number[] = [];
  dataRows.forEach((raw, index) => {
    const record: Record<string, string> = {};
    headers.forEach((header, col) => {
      if (!header) return;
      record[header] = (raw[col] ?? '').trim();
    });
    objects.push(record);
    // +2: header occupies line 1, first data row is line 2
    lineNumbers.push(index + 2);
  });
  return { headers, rows: objects, rawRows: dataRows, lineNumbers };
}

/** RFC-ish pragmatic email check (matches what the backend is likely to accept). */
export function isValidEmail(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/.test(trimmed);
}

export type ImportField = 'email' | 'firstName' | 'lastName' | 'company' | 'tags' | 'consentSource';

export const IMPORT_FIELDS: { field: ImportField; label: string; required: boolean }[] = [
  { field: 'email', label: 'Email address', required: true },
  { field: 'firstName', label: 'First name', required: false },
  { field: 'lastName', label: 'Last name', required: false },
  { field: 'company', label: 'Company', required: false },
  { field: 'tags', label: 'Tags', required: false },
  { field: 'consentSource', label: 'Consent source', required: false },
];

const FIELD_SYNONYMS: Record<ImportField, string[]> = {
  email: ['email', 'email_address', 'e-mail', 'mail', 'emailaddress'],
  firstName: ['first_name', 'firstname', 'first name', 'fname', 'vorname', 'given_name'],
  lastName: ['last_name', 'lastname', 'last name', 'lname', 'surname', 'family_name'],
  company: ['company', 'organization', 'organisation', 'company_name', 'org'],
  tags: ['tags', 'tag', 'labels', 'segments'],
  consentSource: ['consent_source', 'consentsource', 'consent', 'source', 'opt_in', 'optin'],
};

/** Guess which CSV header maps to a field (`null` when nothing matches). */
export function detectColumn(headers: string[], field: ImportField): string | null {
  const synonyms = FIELD_SYNONYMS[field];
  const normalized = headers.map((h) => h.trim().toLowerCase());
  for (const synonym of synonyms) {
    const index = normalized.indexOf(synonym);
    if (index >= 0 && headers[index]) return headers[index] as string;
  }
  for (const synonym of synonyms) {
    const index = normalized.findIndex((h) => h.includes(synonym));
    if (index >= 0 && headers[index]) return headers[index] as string;
  }
  return null;
}

export function autoMapColumns(headers: string[]): Partial<Record<ImportField, string>> {
  const map: Partial<Record<ImportField, string>> = {};
  for (const { field } of IMPORT_FIELDS) {
    const column = detectColumn(headers, field);
    if (column) map[field] = column;
  }
  return map;
}

export interface ImportPreview {
  total: number;
  valid: number;
  invalid: number;
  duplicatesInFile: number;
  blankEmails: number;
  sampleInvalid: { line: number; email: string }[];
}

/** Client-side pre-flight counts shown before hitting the API. */
export function previewImport(
  parsed: ParsedCsv,
  columnMap: Partial<Record<ImportField, string>>,
): ImportPreview {
  const emailColumn = columnMap.email;
  const seen = new Set<string>();
  let valid = 0;
  let invalid = 0;
  let duplicates = 0;
  let blankEmails = 0;
  const sampleInvalid: { line: number; email: string }[] = [];

  parsed.rows.forEach((record, index) => {
    const email = (emailColumn ? record[emailColumn] : '')?.trim() ?? '';
    const line = parsed.lineNumbers[index] ?? index + 2;
    if (!email) {
      blankEmails += 1;
      invalid += 1;
      if (sampleInvalid.length < 5) sampleInvalid.push({ line, email: '(empty)' });
      return;
    }
    if (!isValidEmail(email)) {
      invalid += 1;
      if (sampleInvalid.length < 5) sampleInvalid.push({ line, email });
      return;
    }
    const key = email.toLowerCase();
    if (seen.has(key)) {
      duplicates += 1;
      return;
    }
    seen.add(key);
    valid += 1;
  });

  return {
    total: parsed.rows.length,
    valid,
    invalid,
    duplicatesInFile: duplicates,
    blankEmails,
    sampleInvalid,
  };
}

/** Escape a value for CSV output. */
export function csvEscape(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}
