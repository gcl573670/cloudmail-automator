import {
  classifyHttpFailure,
  classifyNetworkFailure,
  readJson,
  type ProviderError,
  type SendResult,
} from '../providers/types';

export interface ApiRequestOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  fetchImpl?: typeof fetch;
  providerSlug: string;
  requestId?: string;
}

export interface ApiOutcome {
  ok: boolean;
  status: number;
  body: unknown;
  messageId?: string;
  error?: ProviderError;
}

/**
 * Single HTTP entry point for all adapters.
 *
 * Never throws: transport failures are converted into a normalised
 * `ProviderError` so the queue can decide whether to retry.
 */
export async function callProviderApi(options: ApiRequestOptions): Promise<ApiOutcome> {
  const doFetch = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'cloudmail-automator/1.0',
    ...options.headers,
  };
  if (options.requestId) {
    headers['x-request-id'] = options.requestId;
  }

  let response: Response;
  try {
    response = await doFetch(options.url, {
      method: options.method ?? 'POST',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: classifyNetworkFailure(err, options.providerSlug),
    };
  }

  const body = await readJson(response);

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      body,
      error: classifyHttpFailure(
        response.status,
        body,
        response.headers.get('retry-after'),
        options.providerSlug,
      ),
    };
  }

  return { ok: true, status: response.status, body };
}

/** Convenience wrapper used by `send()` implementations. */
export function failure(options: {
  providerSlug: string;
  status: number;
  body: unknown;
  error?: ProviderError;
}): SendResult {
  return {
    ok: false,
    providerSlug: options.providerSlug,
    error: options.error ?? {
      code: 'unknown',
      message: `${options.providerSlug} request failed with status ${options.status}.`,
      permanent: false,
      status: options.status,
      providerRaw: options.body,
    },
  };
}
