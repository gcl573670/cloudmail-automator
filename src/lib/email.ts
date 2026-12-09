/**
 * Email address helpers.
 *
 * Validation is deliberately pragmatic: RFC 5322 full validation rejects
 * legitimate addresses and accepts none, so this checks the shape that
 * actually matters for delivery (local part, dot-separated domain, TLD,
 * length limits) and normalises case for deduplication.
 */
const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;

/** Permissive but safe pattern: no whitespace, exactly one @, valid domain. */
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isValidEmail(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return false;
  const local = email.slice(0, at);
  if (local.length > MAX_LOCAL_LENGTH) return false;
  if (local.includes('..')) return false;
  const domain = email.slice(at + 1);
  if (!domain.includes('.')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return EMAIL_RE.test(email);
}

/** Lower-cased, trimmed form used for uniqueness and suppression lookups. */
export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/** `Ada Lovelace <ada@example.com>` -> `ada@example.com` (best effort). */
export function extractEmail(value: string): string {
  const angle = value.match(/<([^>]+)>/);
  if (angle?.[1]) {
    return angle[1].trim();
  }
  return value.trim();
}

/**
 * Free-mail domains that should never be used as a campaign sender identity
 * (they reject bulk sending). Used for validation warnings only.
 */
export const FREE_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'yandex.com',
]);

export function domainOf(email: string): string {
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).toLowerCase();
}

export function isFreeMailDomain(email: string): boolean {
  return FREE_MAIL_DOMAINS.has(domainOf(email));
}
