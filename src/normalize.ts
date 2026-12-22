import type { NormalizedUrlInfo } from './types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID_REGEX = /^[0-9a-f]{24}$/i;
const NUMERIC_ID_REGEX = /^\d+$/;
const OPAQUE_TOKEN_REGEX = /^[a-z0-9_-]{16,}$/i;

function normalizeSegment(segment: string): string {
  if (!segment) return segment;
  if (UUID_REGEX.test(segment)) return ':uuid';
  if (OBJECT_ID_REGEX.test(segment)) return ':id';
  if (NUMERIC_ID_REGEX.test(segment)) return ':id';
  if (OPAQUE_TOKEN_REGEX.test(segment) && /\d/.test(segment)) return ':token';
  return segment;
}

function normalizePath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => normalizeSegment(segment))
    .join('/');
}

function sortQueryParams(searchParams: URLSearchParams): string {
  const entries = Array.from(searchParams.entries()).sort(([aKey, aVal], [bKey, bVal]) => {
    if (aKey !== bKey) return aKey.localeCompare(bKey);
    return aVal.localeCompare(bVal);
  });
  return new URLSearchParams(entries).toString();
}

export function extractRawUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function extractMethod(input: string | URL | Request, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input !== 'string' && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

export function extractHasSignal(input: string | URL | Request, init?: RequestInit): boolean {
  if (init?.signal != null) return true;
  if (typeof input !== 'string' && !(input instanceof URL) && input.signal != null) {
    // Request instances in Node/Undici expose a default AbortSignal that is never aborted;
    // only treat an explicit RequestInit.signal or a custom Request signal as a timeout guard.
    return false;
  }
  return false;
}

/**
 * Normalize a URL by collapsing dynamic path identifiers (numeric IDs, UUIDs,
 * Mongo ObjectIds, and long alphanumeric tokens containing digits) so repeated
 * calls to different resources group into a single route pattern.
 */
export function normalizeUrl(input: string | URL | Request): NormalizedUrlInfo {
  const rawUrl = extractRawUrl(input);

  try {
    const parsed = new URL(rawUrl, 'http://localhost.invalid');
    const isRelative = parsed.origin === 'http://localhost.invalid' && !/^https?:\/\//i.test(rawUrl);
    const origin = isRelative ? '' : parsed.origin;
    const host = isRelative ? '' : parsed.host;
    const normalizedPath = normalizePath(parsed.pathname);
    const sortedQuery = sortQueryParams(parsed.searchParams);
    const routeKey = `${origin}${normalizedPath}`;
    const canonicalUrl = sortedQuery ? `${origin}${parsed.pathname}?${sortedQuery}` : `${origin}${parsed.pathname}`;

    return {
      rawUrl,
      origin,
      host,
      normalizedPath,
      sortedQuery,
      routeKey,
      canonicalUrl,
    };
  } catch {
    const [withoutQuery = rawUrl] = rawUrl.split('?');
    return {
      rawUrl,
      origin: '',
      host: '',
      normalizedPath: normalizePath(withoutQuery),
      sortedQuery: '',
      routeKey: normalizePath(withoutQuery),
      canonicalUrl: rawUrl,
    };
  }
}
