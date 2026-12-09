import { describe, expect, it } from 'vitest';
import { withQuery } from './api';
import { formatNumber, formatRatio, fromDateTimeLocal, toDateTimeLocal } from './format';

describe('withQuery', () => {
  it('appends only defined, non-empty parameters', () => {
    expect(withQuery('/contacts', { page: 2, search: '', status: undefined, tag: 'vip' })).toBe(
      '/contacts?page=2&tag=vip',
    );
  });

  it('returns the path untouched without query values', () => {
    expect(withQuery('/contacts')).toBe('/contacts');
    expect(withQuery('/contacts', {})).toBe('/contacts');
    expect(withQuery('/contacts', { x: undefined })).toBe('/contacts');
  });

  it('appends with & when the path already has a query string', () => {
    expect(withQuery('/contacts?page=1', { page: 2 })).toBe('/contacts?page=1&page=2');
  });
});

describe('format helpers', () => {
  it('formats numbers with grouping and empty fallbacks', () => {
    expect(formatNumber(3000)).toBe('3,000');
    expect(formatNumber(null)).toBe('—');
    expect(formatNumber(undefined)).toBe('—');
    expect(formatNumber(Number.NaN, 'none')).toBe('none');
  });

  it('formats ratios as percentages', () => {
    expect(formatRatio(0.42)).toBe('42%');
    expect(formatRatio(0)).toBe('0%');
  });

  it('round-trips datetime-local values through ISO UTC', () => {
    const iso = '2026-12-08T10:30:00.000Z';
    const local = toDateTimeLocal(iso);
    expect(local).toHaveLength(16);
    expect(fromDateTimeLocal(local)).toBe(iso);
    expect(fromDateTimeLocal('')).toBeNull();
  });
});
