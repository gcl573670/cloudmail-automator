import { describe, expect, it } from 'vitest';
import {
  autoMapColumns,
  csvEscape,
  isValidEmail,
  parseCsv,
  parseCsvWithHeaders,
  previewImport,
} from './csv';

describe('parseCsv', () => {
  it('parses quoted fields, escaped quotes and CRLF endings', () => {
    const rows = parseCsv('email,first name\r\n"ada@x.io","Ada, ""A"""\r\n');
    expect(rows).toEqual([
      ['email', 'first name'],
      ['ada@x.io', 'Ada, "A"'],
    ]);
  });

  it('keeps newlines inside quoted fields', () => {
    const rows = parseCsv('a,b\n"line1\nline2",ok\n');
    expect(rows[1]).toEqual(['line1\nline2', 'ok']);
  });
});

describe('parseCsvWithHeaders', () => {
  it('maps rows to header keys and tracks line numbers', () => {
    const parsed = parseCsvWithHeaders('email, company\na@b.co, Acme\n\nb@b.co, Globex\n');
    expect(parsed.headers).toEqual(['email', 'company']);
    expect(parsed.rows).toEqual([
      { email: 'a@b.co', company: 'Acme' },
      { email: 'b@b.co', company: 'Globex' },
    ]);
    expect(parsed.lineNumbers).toEqual([2, 3]);
  });
});

describe('autoMapColumns', () => {
  it('detects common header aliases', () => {
    expect(autoMapColumns(['E-Mail', 'First Name', 'Organisation'])).toEqual({
      email: 'E-Mail',
      firstName: 'First Name',
      company: 'Organisation',
    });
  });

  it('returns an empty map when nothing matches', () => {
    expect(autoMapColumns(['colour', 'size'])).toEqual({});
  });
});

describe('isValidEmail', () => {
  it('accepts ordinary addresses and rejects junk', () => {
    expect(isValidEmail(' ada@example.com ')).toBe(true);
    expect(isValidEmail('nope')).toBe(false);
    expect(isValidEmail('a@b')).toBe(false);
    expect(isValidEmail('a@b,c.com')).toBe(false);
  });
});

describe('previewImport', () => {
  it('counts valid, duplicate and invalid rows before uploading', () => {
    const parsed = parseCsvWithHeaders(
      [
        'email',
        'ada@example.com',
        'ADA@example.com', // duplicate (case-insensitive)
        'broken@@example', // invalid
        ',Acme', // blank email in a multi-column row
        'ok@example.com',
      ].join('\n'),
    );

    const preview = previewImport(parsed, { email: 'email' });
    expect(preview.total).toBe(5);
    expect(preview.valid).toBe(2); // ada@ + ok@
    expect(preview.duplicatesInFile).toBe(1);
    expect(preview.invalid).toBe(2); // broken address + blank line
    expect(preview.blankEmails).toBe(1);
    expect(preview.sampleInvalid.length).toBeGreaterThan(0);
  });
});

describe('csvEscape', () => {
  it('quotes values containing commas, quotes or newlines', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape(null)).toBe('');
  });
});
