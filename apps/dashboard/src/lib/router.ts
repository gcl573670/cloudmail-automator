import { useEffect, useState } from 'react';

/** Read the current hash path (`#/contacts` → `/contacts`). Defaults to `/`. */
export function getHashPath(): string {
  if (typeof window === 'undefined') return '/';
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return '/';
  // A query string may ride along in the hash (`#/providers?microsoft=...`);
  // it belongs to the page, not to the route match.
  const path = raw.split('?')[0] ?? '';
  if (!path) return '/';
  return path.startsWith('/') ? path : `/${path}`;
}

/** Read the query string carried inside the hash route. */
export function getHashQuery(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams();
  const raw = window.location.hash.replace(/^#/, '');
  const index = raw.indexOf('?');
  return new URLSearchParams(index >= 0 ? raw.slice(index + 1) : '');
}

/** Drop the query string from the current hash route, keeping the path. */
export function clearHashQuery(): void {
  if (typeof window === 'undefined') return;
  const path = getHashPath();
  if (!window.location.hash.includes('?')) return;
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${window.location.search}#${path}`,
  );
}

/** Navigate to a hash route (`/contacts` → `#/contacts`). */
export function navigate(path: string): void {
  const target = path.startsWith('#') ? path : `#${path}`;
  if (window.location.hash === target) return;
  window.location.hash = target;
}

/** Subscribe to hash-route changes (hand-rolled history API router). */
export function useRoute(): string {
  const [path, setPath] = useState<string>(() => getHashPath());

  useEffect(() => {
    const onChange = () => setPath(getHashPath());
    window.addEventListener('hashchange', onChange);
    window.addEventListener('popstate', onChange);
    onChange();
    return () => {
      window.removeEventListener('hashchange', onChange);
      window.removeEventListener('popstate', onChange);
    };
  }, []);

  return path;
}

/** Split a path into segments: `/campaigns/abc` → `['campaigns', 'abc']`. */
export function splitPath(path: string): string[] {
  return path.split('/').filter(Boolean);
}
