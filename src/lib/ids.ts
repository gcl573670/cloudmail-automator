/** Stable, unique identifier used for every primary key in the schema. */
export function newId(): string {
  return crypto.randomUUID();
}

/** URL-safe random secret (sessions, CSRF tokens, cron tokens). */
export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const b64 = btoa(binary);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** ISO-8601 UTC timestamp with milliseconds (matches the schema defaults). */
export function nowIso(): string {
  return new Date().toISOString();
}

/** ISO date only (YYYY-MM-DD) used for daily usage buckets. */
export function todayIso(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** ISO month only (YYYY-MM) used for monthly quota roll-ups. */
export function monthIso(date: Date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

/** Adds milliseconds to an ISO timestamp and returns ISO. */
export function addMs(iso: string, ms: number): string {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

export function isValidIso(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const t = Date.parse(value);
  return Number.isFinite(t);
}
