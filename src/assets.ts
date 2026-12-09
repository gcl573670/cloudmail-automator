import type { AppContext } from './lib/context';

/**
 * Serves the built React dashboard for every non-API route.
 *
 * `ASSETS` is bound through wrangler.toml `[assets]`. When the dashboard has
 * not been built yet the Worker answers with a clear, non-sensitive message so
 * that `wrangler dev` and CI failures are easy to diagnose.
 */
export async function assetFallback(c: AppContext): Promise<Response> {
  const url = new URL(c.req.url);

  // Never fall back to assets for API-ish paths: those must return JSON 404s.
  if (url.pathname.startsWith('/api/')) {
    return c.json(
      {
        ok: false,
        error: { code: 'not_found', message: `No route for ${url.pathname}.` },
      },
      404,
    );
  }

  try {
    const assetResponse = await c.env.ASSETS.fetch(c.req.raw);
    if (assetResponse.status !== 404) {
      return assetResponse;
    }
  } catch (err) {
    console.warn('assets_fetch_failed', err);
  }

  return new Response(
    'Dashboard assets are not built. Run `npm run build` (or `npm run dev`) first.',
    { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } },
  );
}
