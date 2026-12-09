import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { notFound, payloadTooLarge, validationFailed } from '../lib/errors';
import { audit } from '../security/audit';
import { clientIp, getAuth, ok, readJsonBody, requireAuth } from './helpers';

/**
 * R2-backed template assets (`/api/assets`).
 *
 *   * `POST /`   — authenticated base64 upload (max 2 MB)
 *   * `GET /*`   — public read, so `<img src="/api/assets/...">` works in email
 *   * `DELETE /*`— authenticated removal
 *
 * Keys are normalised and may contain slashes (`templates/logo.png`);
 * traversal outside the bucket namespace is rejected.
 */
export const assetRoutes = new Hono<AppEnv>();

const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const KEY_PREFIX = '/api/assets/';

function normalizeKey(key: string): string {
  const trimmed = key.replace(/^\/+/, '').trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw validationFailed('Invalid asset key.', { field: 'key' });
  }
  return trimmed;
}

function keyFromRequest(pathname: string): string {
  const idx = pathname.indexOf(KEY_PREFIX);
  const raw = idx >= 0 ? pathname.slice(idx + KEY_PREFIX.length) : pathname;
  return normalizeKey(decodeURIComponent(raw));
}

const uploadSchema = z.object({
  key: z.string().min(1, 'An asset key is required.').max(512),
  contentBase64: z.string().min(1, 'Asset content is required.'),
  contentType: z.string().min(1).max(200).default('application/octet-stream'),
});

assetRoutes.post('/', requireAuth(), async (c) => {
  const body = await readJsonBody(c, uploadSchema.parse);
  const key = normalizeKey(body.key);

  let bytes: Uint8Array;
  try {
    const binary = atob(body.contentBase64.replace(/^data:[^,]+,/, ''));
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
  } catch {
    throw validationFailed('contentBase64 is not valid base64.', { field: 'contentBase64' });
  }

  if (bytes.byteLength > MAX_ASSET_BYTES) {
    throw payloadTooLarge('Assets must be 2 MB or smaller.');
  }

  await c.env.R2.put(key, bytes, {
    httpMetadata: { contentType: body.contentType },
  });

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'asset.uploaded',
    targetType: 'asset',
    targetId: key,
    metadata: { bytes: bytes.byteLength, contentType: body.contentType },
    ipAddress: clientIp(c),
  });

  return ok(c, { key, url: `${KEY_PREFIX}${key}`, size: bytes.byteLength }, 201);
});

assetRoutes.get('/*', async (c) => {
  let key: string;
  try {
    key = keyFromRequest(new URL(c.req.url).pathname);
  } catch {
    throw notFound('Asset not found.');
  }

  const object = await c.env.R2.get(key);
  if (!object) {
    throw notFound('Asset not found.');
  }

  const headers = new Headers({
    'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
    'cache-control': 'public, max-age=86400',
    etag: object.httpEtag,
  });

  return new Response(object.body, { status: 200, headers });
});

assetRoutes.delete('/*', requireAuth(), async (c) => {
  let key: string;
  try {
    key = keyFromRequest(new URL(c.req.url).pathname);
  } catch {
    throw notFound('Asset not found.');
  }

  const object = await c.env.R2.head(key);
  if (!object) {
    throw notFound('Asset not found.');
  }

  await c.env.R2.delete(key);

  await audit(c.env.DB, {
    actorUserId: getAuth(c).user.id,
    actorType: 'user',
    action: 'asset.deleted',
    targetType: 'asset',
    targetId: key,
    ipAddress: clientIp(c),
  });

  return ok(c, { deleted: true, key });
});
