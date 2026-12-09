/**
 * CSV parsing and serialisation.
 *
 * Implements RFC 4180 with the pragmatics real-world exports need:
 *   * comma, semicolon and tab auto-detection (header-driven)
 *   * quoted fields containing the delimiter, embedded newlines and "" escapes
 *   * UTF-8 BOM stripping
 *   * CRLF and LF line endings
 *   * header alias mapping (`E-Mail`, `e_mail`, `first name`, ...)
 */

export interface CsvParseResult {
  headers: string[];
  rows: string[][];
}

export function detectDelimiter(sample: string): ',' | ';' | '\t' {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? '';
  const counts: Array<[string, number]> = [
    [',', 0],
    [';', 0],
    ['\t', 0],
  ];
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    for (const [delim] of counts) {
      if (ch === delim) {
        const entry = counts.find((c) => c[0] === delim);
        if (entry) entry[1] += 1;
      }
    }
  }
  counts.sort((a, b) => b[1] - a[1]);
  const best = counts[0];
  if (!best || best[1] === 0) return ',';
  return best[0] as ',' | ';' | '\t';
}

export function parseCsv(input: string, delimiter?: string): CsvParseResult {
  let text = input;
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const delim = delimiter ?? detectDelimiter(text);

  const rows: string[][] = [];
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
    // Skip completely empty lines.
    if (!(row.length === 1 && row[0] === '')) {
      rows.push(row);
    }
    row = [];
  };

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && field === '') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === delim) {
      pushField();
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      pushRow();
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (field !== '' || row.length > 0) {
    pushRow();
  }

  const headers = (rows.shift() ?? []).map((h) => h.trim());
  return { headers, rows };
}

export function serializeCsv(
  headers: string[],
  rows: Array<Array<string | number | null | undefined>>,
): string {
  const escape = (value: string | number | null | undefined): string => {
    const s = value === null || value === undefined ? '' : String(value);
    if (/[",\r\n]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [headers.map(escape).join(',')];
  for (const row of rows) {
    lines.push(row.map(escape).join(','));
  }
  return lines.join('\r\n');
}

/** Normalises a header cell for alias matching: `First Name` -> `first name`. */
export function normalizeHeader(header: string): string {
  return header
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
}

const HEADER_ALIASES: Record<string, string> = {
  email: 'email',
  'e mail': 'email',
  'email address': 'email',
  'email id': 'email',
  mail: 'email',
  'first name': 'firstName',
  firstname: 'firstName',
  fname: 'firstName',
  'given name': 'firstName',
  'last name': 'lastName',
  lastname: 'lastName',
  lname: 'lastName',
  surname: 'lastName',
  'family name': 'lastName',
  company: 'company',
  organisation: 'company',
  organization: 'company',
  'company name': 'company',
  tags: 'tags',
  tag: 'tags',
  'consent source': 'consentSource',
  consent_source: 'consentSource',
  source: 'source',
  status: 'status',
  phone: 'phone',
  city: 'city',
  country: 'country',
};

/** Maps raw headers to canonical field names; unknown headers become custom fields. */
export function mapHeaders(headers: string[]): Array<string | null> {
  return headers.map((raw) => {
    const normalized = normalizeHeader(raw);
    const alias = HEADER_ALIASES[normalized];
    if (alias) return alias;
    if (normalized === '') return null;
    return `custom:${normalized.replace(/[^\w ]/g, '').replace(/\s+/g, '_')}`;
  });
}

/** Splits a tags cell: `a, b; c` -> `['a','b','c']`. */
export function parseTags(value: string): string[] {
  return value
    .split(/[,;|]/g)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 25)
    .map((t) => t.slice(0, 40));
}
