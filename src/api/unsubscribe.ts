import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../lib/context';
import { validationFailed } from '../lib/errors';
import { enforceRateLimit, RATE_LIMITS } from '../security/rateLimit';
import { first } from '../database/db';
import { processUnsubscribe, verifyUnsubscribeToken } from '../compliance/unsubscribe';
import { escapeHtml } from '../templates/sanitize';
import { clientIp, ok, readJsonBody, userAgent } from './helpers';

/**
 * Public unsubscribe surfaces.
 *
 *   * `POST /api/unsubscribe` — JSON API used by the landing page, plus the
 *     RFC 8058 one-click form body (`List-Unsubscribe=One-Click`)
 *   * `GET /u/:token` — the landing page itself, served from `publicUnsubscribeRoutes`
 *
 * Processing is idempotent: repeating the request is a success, not an error.
 */
export const unsubscribeRoutes = new Hono<AppEnv>();

const jsonSchema = z.object({
  token: z.string().min(1, 'Unsubscribe token is required.'),
  reason: z.string().max(500).optional(),
});

unsubscribeRoutes.post('/', async (c) => {
  await enforceRateLimit(
    c.env.DB,
    `unsubscribe:${clientIp(c) ?? 'unknown'}`,
    RATE_LIMITS.unsubscribe,
    'Too many unsubscribe requests. Please retry later.',
  );

  const contentType = c.req.header('content-type') ?? '';
  let token: string;
  let reason: string | undefined;

  if (contentType.includes('application/x-www-form-urlencoded')) {
    // RFC 8058 one-click: body is `List-Unsubscribe=One-Click`, the token
    // travels as a query parameter on the List-Unsubscribe URL.
    const raw = await c.req.text();
    const params = new URLSearchParams(raw);
    token = c.req.query('token') ?? params.get('token') ?? '';
    reason = params.get('reason') ?? undefined;
    if (!token) {
      throw validationFailed('Unsubscribe token is required.', { field: 'token' });
    }
  } else {
    const body = await readJsonBody(c, jsonSchema.parse);
    token = body.token;
    reason = body.reason;
  }

  const payload = await verifyUnsubscribeToken(c.env, token);
  if (!payload.valid || !payload.contactId) {
    throw validationFailed('This unsubscribe link is invalid or has expired.', {
      field: 'token',
    });
  }

  const result = await processUnsubscribe(c.env, {
    contactId: payload.contactId,
    source: 'link',
    reason: reason ?? 'one-click unsubscribe',
    ipAddress: clientIp(c),
    userAgent: userAgent(c),
  });

  if (!result.ok) {
    // A token pointing at a deleted contact still answers honestly.
    throw validationFailed('This unsubscribe link is invalid or has expired.', {
      field: 'token',
    });
  }

  return ok(c, {
    unsubscribed: true,
    email: result.email ?? null,
    alreadyUnsubscribed: result.alreadyUnsubscribed ?? false,
  });
});

// ---------------------------------------------------------------------------
// Landing page (mounted at /u)
// ---------------------------------------------------------------------------

export const publicUnsubscribeRoutes = new Hono<AppEnv>();

function page(title: string, bodyHtml: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;
         background:#0f172a; color:#e2e8f0; display:flex; min-height:100vh;
         align-items:center; justify-content:center; padding:24px; }
  .card { background:#1e293b; border:1px solid #334155; border-radius:14px;
          padding:32px; max-width:520px; width:100%; box-shadow:0 10px 40px rgba(0,0,0,.35); }
  h1 { font-size:1.25rem; margin:0 0 12px; }
  p { line-height:1.6; color:#cbd5e1; margin:0 0 16px; word-break:break-word; }
  .email { font-weight:600; color:#f8fafc; }
  button { appearance:none; border:0; border-radius:10px; padding:12px 20px; font-size:1rem;
           font-weight:600; background:#2563eb; color:#fff; cursor:pointer; width:100%; }
  button:hover { background:#1d4ed8; }
  button[disabled] { background:#475569; cursor:default; }
  .ok { color:#4ade80; font-weight:600; }
  .err { color:#f87171; font-weight:600; }
  .fine { font-size:.8rem; color:#94a3b8; margin-top:16px; }
</style>
</head>
<body><div class="card">${bodyHtml}</div></body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}

publicUnsubscribeRoutes.get('/:token', async (c) => {
  const token = c.req.param('token');
  const payload = await verifyUnsubscribeToken(c.env, token);

  if (!payload.valid || !payload.contactId) {
    return page(
      'Unsubscribe',
      `<h1>Unsubscribe</h1>
       <p class="err">This unsubscribe link is invalid or has expired.</p>
       <p class="fine">You can unsubscribe from any email we send using the link in its footer.</p>`,
    );
  }

  const contact = await first<{ email: string }>(
    c.env.DB,
    `SELECT email FROM contacts WHERE id = ?`,
    [payload.contactId],
  );
  const emailHtml = contact
    ? `<p>Confirm that <span class="email">${escapeHtml(contact.email)}</span> should stop receiving our emails.</p>`
    : `<p>Confirm that this address should stop receiving our emails.</p>`;

  return page(
    'Confirm unsubscribe',
    `<h1>Unsubscribe</h1>
     ${emailHtml}
     <button id="confirm" type="button">Unsubscribe me</button>
     <p id="result" hidden></p>
     <p class="fine">This action takes effect immediately and applies to every list.</p>
     <script>
       (function () {
         var token = ${JSON.stringify(token)};
         var btn = document.getElementById('confirm');
         var out = document.getElementById('result');
         btn.addEventListener('click', function () {
           btn.disabled = true;
           btn.textContent = 'Unsubscribing…';
           fetch('/api/unsubscribe', {
             method: 'POST',
             headers: { 'content-type': 'application/json' },
             body: JSON.stringify({ token: token, reason: 'landing page' })
           })
             .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
             .then(function (r) {
               out.hidden = false;
               if (r.ok && r.data && r.data.ok) {
                 out.className = 'ok';
                 out.textContent = 'You have been unsubscribed.';
                 btn.textContent = 'Done';
               } else {
                 out.className = 'err';
                 out.textContent = (r.data && r.data.error && r.data.error.message) || 'Could not unsubscribe. Please use the link in the email footer.';
                 btn.disabled = false;
                 btn.textContent = 'Unsubscribe me';
               }
             })
             .catch(function () {
               out.hidden = false;
               out.className = 'err';
               out.textContent = 'Network error. Please try again.';
               btn.disabled = false;
               btn.textContent = 'Unsubscribe me';
             });
         });
       })();
     </script>`,
  );
});
