import { analyzeRecords, formatReport } from './analyze';
import { extractHasSignal, extractMethod, normalizeUrl } from './normalize';
import type {
  FetchBlackbox,
  FetchBlackboxOptions,
  FetchBlackboxReport,
  FetchFinding,
  FetchLike,
  FetchRecord,
  FindingKind,
  UrlMatcher,
} from './types';

export { analyzeRecords, formatReport } from './analyze';
export { normalizeUrl } from './normalize';
export type {
  AnalyzeOptions,
  FetchBlackbox,
  FetchBlackboxOptions,
  FetchBlackboxReport,
  FetchBlackboxSummary,
  FetchFinding,
  FetchLike,
  FetchRecord,
  FindingKind,
  FindingSeverity,
  NormalizedUrlInfo,
  UrlMatcher,
} from './types';

const DEFAULT_FAIL_ON: FindingKind[] = [
  'missing-timeout',
  'n-plus-one',
  'retry-storm',
  'duplicate-inflight',
];

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

/** Error thrown by `box.assertClean()` when outbound HTTP issues are detected. */
export class FetchBlackboxError extends Error {
  public readonly report: FetchBlackboxReport;

  constructor(message: string, report: FetchBlackboxReport) {
    super(message);
    this.name = 'FetchBlackboxError';
    this.report = report;
  }
}

function matchesUrlRule(value: string, rules: UrlMatcher[] | undefined, exact: boolean): boolean {
  if (!rules || rules.length === 0) return false;
  for (const rule of rules) {
    if (typeof rule === 'string') {
      if (exact ? value === rule : value.includes(rule)) return true;
    } else if (rule.test(value)) {
      return true;
    }
  }
  return false;
}

function captureCallerFrame(): string | undefined {
  const stack = new Error().stack;
  if (!stack) return undefined;
  const lines = stack.split('\n').slice(1);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    if (
      line.includes('fetch-blackbox') &&
      !line.includes('.test.') &&
      !line.includes('examples')
    ) {
      continue;
    }
    return line.replace(/^at\s+/, '');
  }
  return undefined;
}

/**
 * Create a zero-dependency outbound `fetch` flight recorder that detects missing
 * timeouts, N+1 HTTP loops, duplicate concurrent requests, retry storms, and
 * slow calls in Node.js servers and test suites.
 */
export function createFetchBlackbox(options: FetchBlackboxOptions = {}): FetchBlackbox {
  const patchGlobal = options.patchGlobal ?? true;
  const originalGlobalFetch = globalThis.fetch;
  const baseFetch: FetchLike = options.fetchImpl ?? originalGlobalFetch;

  if (typeof baseFetch !== 'function') {
    throw new Error('[fetch-blackbox] No fetch implementation found. Pass `fetchImpl` or use Node.js 18+.');
  }

  const maxRecords = options.maxRecords ?? 500;
  const captureCallsite = options.captureCallsite ?? true;
  const now = options.now ?? (() => Date.now());
  const failOn = options.failOn ?? DEFAULT_FAIL_ON;
  const onFinding = options.onFinding;

  let records: FetchRecord[] = [];
  let nextId = 1;
  let destroyed = false;
  const inFlightCounts = new Map<string, number>();
  const emittedFindingKeys = new Set<string>();

  const analyzeOptions = {
    requireTimeout: options.requireTimeout,
    nPlusOneThreshold: options.nPlusOneThreshold,
    nPlusOneWindowMs: options.nPlusOneWindowMs,
    retryStormThreshold: options.retryStormThreshold,
    retryStormWindowMs: options.retryStormWindowMs,
    slowRequestMs: options.slowRequestMs,
    detectDuplicates: options.detectDuplicates,
  };

  const pushRecord = (record: FetchRecord): void => {
    records.push(record);
    if (records.length > maxRecords) {
      records.splice(0, records.length - maxRecords);
    }

    if (onFinding) {
      const currentReport = analyzeRecords(records, analyzeOptions);
      for (const finding of currentReport.findings) {
        const key = `${finding.kind}:${finding.method}:${finding.route}`;
        if (!emittedFindingKeys.has(key)) {
          emittedFindingKeys.add(key);
          onFinding(finding);
        }
      }
    }
  };

  const wrappedFetch: FetchLike = async (input, init) => {
    const info = normalizeUrl(input);
    const shouldIgnore =
      matchesUrlRule(info.host, options.ignoreHosts, true) ||
      matchesUrlRule(info.rawUrl, options.ignoreUrls, false);

    if (shouldIgnore) {
      return baseFetch(input, init);
    }

    const method = extractMethod(input, init);
    const hasTimeoutSignal = extractHasSignal(input, init);
    const callsite = captureCallsite ? captureCallerFrame() : undefined;
    const isIdempotent = IDEMPOTENT_METHODS.has(method);
    const inFlightKey = `${method} ${info.canonicalUrl}`;

    let concurrentDuplicates = 0;
    if (isIdempotent) {
      const active = inFlightCounts.get(inFlightKey) ?? 0;
      concurrentDuplicates = active;
      inFlightCounts.set(inFlightKey, active + 1);
    }

    const startedAt = now();
    let status: number | null = null;
    let ok = false;
    let errorMessage: string | undefined;

    try {
      const response = await baseFetch(input, init);
      status = response.status;
      ok = response.ok;
      return response;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const endedAt = now();
      if (isIdempotent) {
        const remaining = (inFlightCounts.get(inFlightKey) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightCounts.delete(inFlightKey);
        } else {
          inFlightCounts.set(inFlightKey, remaining);
        }
      }

      pushRecord({
        id: nextId++,
        method,
        url: info.rawUrl,
        origin: info.origin,
        host: info.host,
        normalizedPath: info.normalizedPath,
        routeKey: info.routeKey,
        canonicalUrl: info.canonicalUrl,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        status,
        ok,
        error: errorMessage,
        hasTimeoutSignal,
        concurrentDuplicates,
        callsite,
      });
    }
  };

  if (patchGlobal) {
    globalThis.fetch = wrappedFetch;
  }

  const report = (): FetchBlackboxReport => analyzeRecords(records, analyzeOptions);

  const box: FetchBlackbox = {
    fetch: wrappedFetch,
    getRecords: () => [...records],
    report,
    formatReport: () => formatReport(report()),
    assertClean: (kinds = failOn) => {
      const currentReport = report();
      const targetKinds = new Set(kinds);
      const matching = currentReport.findings.filter((f) => targetKinds.has(f.kind));
      if (matching.length > 0) {
        const filtered: FetchBlackboxReport = { ...currentReport, findings: matching };
        throw new FetchBlackboxError(formatReport(filtered), filtered);
      }
    },
    reset: () => {
      records = [];
      emittedFindingKeys.clear();
      inFlightCounts.clear();
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (patchGlobal && globalThis.fetch === wrappedFetch) {
        globalThis.fetch = originalGlobalFetch;
      }
    },
  };

  return box;
}

/**
 * Run an async function inside a temporary `fetch-blackbox` scope and guarantee
 * cleanup even if the callback throws.
 */
export async function withFetchBlackbox<T>(
  fn: (box: FetchBlackbox) => Promise<T>,
  options: FetchBlackboxOptions = {},
): Promise<{ result: T; report: FetchBlackboxReport }> {
  const box = createFetchBlackbox(options);
  try {
    const result = await fn(box);
    return { result, report: box.report() };
  } finally {
    box.destroy();
  }
}
