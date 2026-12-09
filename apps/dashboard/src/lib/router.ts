import { useEffect, useState } from 'react';

/** Read the current hash path (`#/contacts` → `/contacts`). Defaults to `/`. */
export function getHashPath(): string {
  if (typeof window === 'undefined') return '/';
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return '/';
  return raw.startsWith('/') ? raw : `/${raw}`;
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
