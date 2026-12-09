/**
 * Cryptographic primitives.
 *
 * Design notes
 * ------------
 * * Passwords use PBKDF2-HMAC-SHA256 via the platform WebCrypto API (native,
 *   no dependency, available in workerd). The runtime hard-caps PBKDF2 at
 *   100,000 iterations (`deriveBits` throws `NotSupportedError` above that),
 *   and the free plan caps a request at 10 ms of CPU time — the default is
 *   the maximum the runtime accepts, which also fits the CPU budget. See
 *   docs/SECURITY.md for the trade-off discussion.
 * * Session ids and CSRF tokens are stored only as SHA-256 digests, so a
 *   database leak cannot be replayed as a live session.
 * * Comparison of secrets always uses a constant-time path.
 */

/**
 * Default PBKDF2 iterations.
 *
 * Hard limit: the Workers runtime rejects iteration counts above 100,000 with
 * `NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not
 * supported`, so 100,000 is the strongest work factor the platform allows —
 * regardless of plan or CPU budget. (~3 ms of CPU, inside the free plan's
 * 10 ms request budget.)
 */
export const DEFAULT_PBKDF2_ITERATIONS = 100_000;

const encoder = new TextEncoder();

function b64url(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(value: string): ArrayBuffer {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function importHmacKey(raw: string | ArrayBuffer): Promise<CryptoKey> {
  const keyData = typeof raw === 'string' ? encoder.encode(raw) : raw;
  return crypto.subtle.importKey('raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
}

/** Raw SHA-256 digest of a string. */
export async function sha256(input: string | ArrayBuffer): Promise<ArrayBuffer> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  return crypto.subtle.digest('SHA-256', data);
}

/** SHA-256 digest as base64url (used for session id / token lookup keys). */
export async function sha256Url(input: string): Promise<string> {
  return b64url(await sha256(input));
}

/** SHA-256 digest as lowercase hex. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await sha256(input);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** HMAC-SHA256 as base64url. */
export async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return b64url(signature);
}

/**
 * HMAC-SHA256 as lowercase hex — the encoding most webhook providers
 * (Brevo, Mailjet, Stripe-style signatures) publish in their docs.
 */
export async function hmacSignHex(secret: string, data: string): Promise<string> {
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Verifies an HMAC-SHA256 hex signature in constant time. */
export async function hmacVerifyHex(
  secret: string,
  data: string,
  signature: string,
): Promise<boolean> {
  const expected = await hmacSignHex(secret, data);
  return timingSafeEqual(signature.toLowerCase(), expected);
}

/**
 * Verifies an HMAC-SHA256 signature in constant time.
 */
export async function hmacVerify(
  secret: string,
  data: string,
  signature: string,
): Promise<boolean> {
  const expected = await hmacSign(secret, data);
  return timingSafeEqual(expected, signature);
}

/** Constant-time string comparison (length-independent early exit removed). */
export function timingSafeEqual(a: string, b: string): boolean {
  const max = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < max; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

function bytesToB64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Cryptographically random, URL-safe token. */
export function secureToken(bytes = 32): string {
  return bytesToB64Url(randomBytes(bytes));
}

/**
 * Hashes a password.
 *
 * Format: `pbkdf2-sha256$<iterations>$<salt-b64url>$<hash-b64url>`
 * The algorithm prefix and iteration count are stored so parameters can be
 * upgraded later without invalidating existing credentials.
 */
export async function hashPassword(
  password: string,
  iterations: number = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  return `pbkdf2-sha256$${iterations}$${bytesToB64Url(salt)}$${b64url(bits)}`;
}

/** Verifies a password against a stored hash. Never throws on malformed input. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') {
      return false;
    }
    const iterations = Number.parseInt(parts[1]!, 10);
    if (!Number.isFinite(iterations) || iterations < 1 || iterations > 5_000_000) {
      return false;
    }
    const salt = fromB64url(parts[2]!);
    const expected = fromB64url(parts[3]!);

    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits'],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      key,
      256,
    );
    const actual = new Uint8Array(bits);
    const expectedBytes = new Uint8Array(expected);
    if (actual.length !== expectedBytes.length) {
      return false;
    }
    let diff = 0;
    for (let i = 0; i < actual.length; i += 1) {
      diff |= actual[i]! ^ expectedBytes[i]!;
    }
    return diff === 0;
  } catch {
    return false;
  }
}

/**
 * Signs a value with the application secret, producing `payload.signature`.
 * Used for unsubscribe links and other stateless, publicly reachable tokens.
 */
export async function signValue(secret: string, payload: string): Promise<string> {
  const signature = await hmacSign(secret, payload);
  return `${payload}.${signature}`;
}

/** Verifies a `payload.signature` pair produced by {@link signValue}. */
export async function verifySignedValue(secret: string, signed: string): Promise<string | null> {
  const idx = signed.lastIndexOf('.');
  if (idx <= 0) {
    return null;
  }
  const payload = signed.slice(0, idx);
  const signature = signed.slice(idx + 1);
  const ok = await hmacVerify(secret, payload, signature);
  return ok ? payload : null;
}
