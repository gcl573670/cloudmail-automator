/**
 * AWS Signature Version 4 request signing.
 *
 * Implemented with WebCrypto only (no AWS SDK) to keep the Worker dependency
 * free and well inside the 10 ms CPU budget of the free plan.
 * Reference: https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 */

const encoder = new TextEncoder();

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data));
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(data));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface SignInput {
  method: string;
  /** Path only, e.g. `/v2/email/outbound-emails`. */
  path: string;
  /** Query string without leading `?` (may be empty). */
  query?: string;
  headers: Record<string, string>;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  /** Overrides `x-amz-date` (tests use a fixed clock). */
  date?: Date;
}

export interface SignedRequest {
  headers: Record<string, string>;
  authorization: string;
}

/** Returns the headers that must be sent, including `Authorization`. */
export async function signAwsV4(input: SignInput): Promise<SignedRequest> {
  const date = input.date ?? new Date();
  const amzDate =
    date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}/, '') + 'Z';
  const dateStamp = amzDate.slice(0, 8);

  const payloadHash = await sha256Hex(input.body);

  const lowerHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers)) {
    lowerHeaders[key.toLowerCase()] = value.trim().replace(/\s+/g, ' ');
  }
  lowerHeaders['x-amz-date'] = amzDate;
  lowerHeaders['content-type'] = lowerHeaders['content-type'] ?? 'application/json';

  const signedHeaderNames = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${lowerHeaders[name]}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalQuery = (input.query ?? '')
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf('=');
      const k = idx === -1 ? pair : pair.slice(0, idx);
      const v = idx === -1 ? '' : pair.slice(idx + 1);
      return `${encodeRfc3986(k)}=${encodeRfc3986(v)}`;
    })
    .sort()
    .join('&');

  const canonicalRequest = [
    input.method.toUpperCase(),
    input.path || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join(
    '\n',
  );

  const kDate = await hmac(encoder.encode(`AWS4${input.secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, input.region);
  const kService = await hmac(kRegion, input.service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = toHex(await hmac(kSigning, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    headers: { ...lowerHeaders, authorization },
    authorization,
  };
}
