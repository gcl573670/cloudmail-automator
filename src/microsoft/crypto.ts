/**
 * Encryption at rest for Microsoft OAuth tokens.
 *
 * Access and refresh tokens are secrets with a lifetime, so they are stored
 * encrypted in D1 instead of in a Worker secret (which is static) or in
 * `providers.config` (which the dashboard reads).
 *
 * Scheme: AES-256-GCM with a key derived from `SESSION_SECRET`
 * (SHA-256 -> raw AES key). Format: `v1.<base64url(iv)>.<base64url(ct)>`.
 * The version prefix lets us rotate the scheme later without guessing.
 *
 * If `SESSION_SECRET` is missing the functions throw: storing a live Microsoft
 * session unencrypted is never an acceptable fallback.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), '='));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importKey(env: { SESSION_SECRET?: string }): Promise<CryptoKey> {
  const secret = env.SESSION_SECRET;
  if (!secret) {
    throw new Error(
      'SESSION_SECRET is required to store Microsoft OAuth tokens. Set it with ' +
        '`wrangler secret put SESSION_SECRET` before connecting a Microsoft account.',
    );
  }
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(
  env: { SESSION_SECRET?: string },
  plaintext: string,
): Promise<string> {
  const key = await importKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plaintext),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

export async function decryptSecret(
  env: { SESSION_SECRET?: string },
  encoded: string,
): Promise<string> {
  const [version, ivPart, ctPart] = encoded.split('.');
  if (version !== 'v1' || !ivPart || !ctPart) {
    throw new Error('Unsupported Microsoft token payload format.');
  }
  const key = await importKey(env);
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64Url(ivPart) },
      key,
      fromBase64Url(ctPart),
    );
    return decoder.decode(plaintext);
  } catch {
    throw new Error(
      'Could not decrypt the stored Microsoft token (SESSION_SECRET changed?). ' +
        'Reconnect the Microsoft account.',
    );
  }
}
