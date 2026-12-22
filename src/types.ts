export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type FindingKind =
  | 'missing-timeout'
  | 'n-plus-one'
  | 'duplicate-inflight'
  | 'retry-storm'
  | 'slow-request';

export type FindingSeverity = 'warn' | 'error';

export type UrlMatcher = string | RegExp;

export interface NormalizedUrlInfo {
  rawUrl: string;
  origin: string;
  host: string;
  normalizedPath: string;
  /** Sorted query string for exact duplicate comparison, without leading `?`. */
  sortedQuery: string;
  /** Method-agnostic route pattern (`origin + normalizedPath`). */
  routeKey: string;
  /** Canonical URL including sorted query parameters for duplicate detection. */
  canonicalUrl: string;
}

export interface FetchRecord {
  id: number;
  method: string;
  url: string;
  origin: string;
  host: string;
  normalizedPath: string;
  routeKey: string;
  canonicalUrl: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  status: number | null;
  ok: boolean;
  error?: string;
  hasTimeoutSignal: boolean;
  concurrentDuplicates: number;
  callsite?: string;
}

export interface FetchFinding {
  kind: FindingKind;
  severity: FindingSeverity;
  route: string;
  method: string;
  count: number;
  message: string;
  suggestion: string;
  samples: string[];
  callsites: string[];
}

export interface FetchBlackboxSummary {
  totalRequests: number;
  failedRequests: number;
  withoutTimeout: number;
  duplicateRequests: number;
  totalDurationMs: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

export interface FetchBlackboxReport {
  generatedAt: string;
  summary: FetchBlackboxSummary;
  findings: FetchFinding[];
  records: FetchRecord[];
}

export interface FetchBlackboxOptions {
  /** Replace `globalThis.fetch` automatically. Defaults to `true`. */
  patchGlobal?: boolean;
  /** Custom underlying fetch implementation to wrap (defaults to `globalThis.fetch`). */
  fetchImpl?: FetchLike;
  /** Flag requests that do not pass an `AbortSignal` (`init.signal` or `Request.signal`). Defaults to `true`. */
  requireTimeout?: boolean;
  /** Minimum requests to the same normalized route within `nPlusOneWindowMs` to flag N+1. Defaults to `5`. */
  nPlusOneThreshold?: number;
  /** Time window in ms for grouping N+1 requests. Defaults to `5000`. */
  nPlusOneWindowMs?: number;
  /** Minimum failed requests (5xx, 429, or network error) to the same route within `retryStormWindowMs`. Defaults to `3`. */
  retryStormThreshold?: number;
  /** Time window in ms for grouping retry-storm failures. Defaults to `5000`. */
  retryStormWindowMs?: number;
  /** Flag requests taking at least this many ms. Defaults to `1000`. */
  slowRequestMs?: number;
  /** Flag concurrent identical in-flight idempotent requests (GET/HEAD). Defaults to `true`. */
  detectDuplicates?: boolean;
  /** Capture the first caller stack frame for each request. Defaults to `true`. */
  captureCallsite?: boolean;
  /** Maximum records kept in the internal ring buffer. Defaults to `500`. */
  maxRecords?: number;
  /** Hostnames (exact string or RegExp) to skip recording. */
  ignoreHosts?: UrlMatcher[];
  /** Full URL patterns (substring or RegExp) to skip recording. */
  ignoreUrls?: UrlMatcher[];
  /** Finding kinds that cause `assertClean()` to throw. */
  failOn?: FindingKind[];
  /** Optional real-time callback invoked whenever a new finding is detected. */
  onFinding?: (finding: FetchFinding) => void;
  /** Optional custom clock for deterministic testing (defaults to `Date.now`). */
  now?: () => number;
}

export interface AnalyzeOptions {
  requireTimeout?: boolean;
  nPlusOneThreshold?: number;
  nPlusOneWindowMs?: number;
  retryStormThreshold?: number;
  retryStormWindowMs?: number;
  slowRequestMs?: number;
  detectDuplicates?: boolean;
}

export interface FetchBlackbox {
  /** Wrapped `fetch` function that records every non-ignored call. */
  readonly fetch: FetchLike;
  /** Returns a shallow copy of recorded outbound requests. */
  getRecords(): FetchRecord[];
  /** Analyzes recorded requests and returns structured diagnostics. */
  report(): FetchBlackboxReport;
  /** Formats the current report into a clean human-readable text summary. */
  formatReport(): string;
  /** Throws a `FetchBlackboxError` if any matching findings exist. */
  assertClean(kinds?: FindingKind[]): void;
  /** Clears recorded requests and resets live finding deduplication. */
  reset(): void;
  /** Restores `globalThis.fetch` if this instance patched it. */
  destroy(): void;
}
