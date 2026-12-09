/** Date / number / percent formatting helpers (deterministic, locale fixed to en-US). */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const EMPTY = '—';

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function toDate(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `2026-12-08T10:00:00.000Z` → `Dec 8, 2026, 10:00` (UTC). */
export function formatDateTime(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return EMPTY;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

/** `2026-12-08T10:00:00.000Z` → `Dec 8, 2026` (UTC). */
export function formatDate(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return EMPTY;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

/** `2026-12-08T10:00:00.000Z` → `10:00` (UTC). */
export function formatTime(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  if (!date) return EMPTY;
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

/** Quota bucket day (`YYYY-MM-DD`) or ISO timestamp → `2026-12-08`. */
export function formatDay(value: string | null | undefined): string {
  if (!value) return EMPTY;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  const date = toDate(value);
  if (!date) return EMPTY;
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** `2026-12-08` → `Dec 8` (used for chart axis labels). */
export function formatDayShort(value: string | null | undefined): string {
  if (!value) return EMPTY;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match) {
    const month = MONTHS[Number(match[2]) - 1] ?? match[2];
    return `${month} ${Number(match[3])}`;
  }
  const date = toDate(value);
  if (!date) return EMPTY;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/** ISO timestamp → value for `<input type="datetime-local">` in local time. */
export function toDateTimeLocal(value: string | null | undefined): string {
  const date = toDate(value);
  if (!date) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

/** `<input type="datetime-local">` value → ISO-8601 UTC string. */
export function fromDateTimeLocal(value: string): string | null {
  const date = toDate(value);
  return date ? date.toISOString() : null;
}

/** Grouped integer/decimal formatting. `null`/`NaN` → fallback. */
export function formatNumber(value: number | null | undefined, fallback: string = EMPTY): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback;
  return new Intl.NumberFormat('en-US').format(value);
}

/** Compact formatting for tight spaces: `1200` → `1.2k`. */
export function formatCompact(value: number | null | undefined, fallback: string = EMPTY): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback;
  const abs = Math.abs(value);
  if (abs < 1000) return String(Math.round(value));
  if (abs < 1_000_000) return `${trimZero((value / 1000).toFixed(1))}k`;
  if (abs < 1_000_000_000) return `${trimZero((value / 1_000_000).toFixed(1))}M`;
  return `${trimZero((value / 1_000_000_000).toFixed(1))}B`;
}

function trimZero(text: string): string {
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** `formatPercent(3, 4)` → `75%`. Division by zero → `0%`. */
export function formatPercent(part: number, total: number, fallback: string = '0%'): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return fallback;
  const pct = (part / total) * 100;
  const rounded = Math.abs(pct) < 10 ? Math.round(pct * 10) / 10 : Math.round(pct);
  return `${rounded}%`;
}

/** `0.42` → `42%`. */
export function formatRatio(value: number | null | undefined, fallback: string = '0%'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return fallback;
  return formatPercent(value * 100, 100, fallback);
}

/** `1536` → `1.5 KB`. */
export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EMPTY;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${trimZero((value / 1024).toFixed(1))} KB`;
  return `${trimZero((value / (1024 * 1024)).toFixed(1))} MB`;
}

/** `42` + `subscriber` → `42 subscribers`. */
export function pluralize(count: number, singular: string, plural?: string): string {
  const word = count === 1 ? singular : (plural ?? `${singular}s`);
  return `${formatNumber(count)} ${word}`;
}

/** Relative time like `5 min ago` / `in 2 days`. */
export function formatRelative(value: string | null | undefined, now: number = Date.now()): string {
  const date = toDate(value);
  if (!date) return EMPTY;
  const diffSeconds = Math.round((date.getTime() - now) / 1000);
  const abs = Math.abs(diffSeconds);
  const suffix = diffSeconds < 0 ? 'ago' : 'from now';
  if (abs < 60) return abs < 10 ? 'just now' : `${abs} sec ${suffix}`;
  const minutes = Math.round(abs / 60);
  if (minutes < 60) return `${minutes} min ${suffix}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ${suffix}`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ${suffix}`;
  return formatDate(date);
}
