import type {
  AnalyzeOptions,
  FetchBlackboxReport,
  FetchBlackboxSummary,
  FetchFinding,
  FetchRecord,
} from './types';

const DEFAULT_ANALYZE: Required<AnalyzeOptions> = {
  requireTimeout: true,
  nPlusOneThreshold: 5,
  nPlusOneWindowMs: 5000,
  retryStormThreshold: 3,
  retryStormWindowMs: 5000,
  slowRequestMs: 1000,
  detectDuplicates: true,
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function uniqueStrings(values: Array<string | undefined>, limit = 3): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (!val || out.includes(val)) continue;
    out.push(val);
    if (out.length >= limit) break;
  }
  return out;
}

function groupByRoute(records: FetchRecord[]): Map<string, FetchRecord[]> {
  const map = new Map<string, FetchRecord[]>();
  for (const record of records) {
    const key = `${record.method} ${record.routeKey}`;
    const list = map.get(key);
    if (list) {
      list.push(record);
    } else {
      map.set(key, [record]);
    }
  }
  return map;
}

function isRetryableFailure(record: FetchRecord): boolean {
  if (record.error) return true;
  if (record.status === null) return true;
  return record.status === 429 || record.status >= 500;
}

function findLargestWindow(records: FetchRecord[], windowMs: number): FetchRecord[] {
  if (records.length === 0) return [];
  const sorted = [...records].sort((a, b) => a.startedAt - b.startedAt);
  let best: FetchRecord[] = [];
  let left = 0;

  for (let right = 0; right < sorted.length; right++) {
    const rightRec = sorted[right]!;
    while (left < right && rightRec.startedAt - sorted[left]!.startedAt > windowMs) {
      left++;
    }
    const size = right - left + 1;
    if (size > best.length) {
      best = sorted.slice(left, right + 1);
    }
  }

  return best;
}

function computeAverageGapMs(records: FetchRecord[]): number {
  if (records.length < 2) return 0;
  let totalGap = 0;
  for (let i = 1; i < records.length; i++) {
    totalGap += Math.max(0, records[i]!.startedAt - records[i - 1]!.startedAt);
  }
  return round1(totalGap / (records.length - 1));
}

function buildSummary(records: FetchRecord[]): FetchBlackboxSummary {
  const totalRequests = records.length;
  let failedRequests = 0;
  let withoutTimeout = 0;
  let duplicateRequests = 0;
  let totalDurationMs = 0;
  let maxDurationMs = 0;

  for (const record of records) {
    if (!record.ok) failedRequests++;
    if (!record.hasTimeoutSignal) withoutTimeout++;
    if (record.concurrentDuplicates > 0) duplicateRequests++;
    totalDurationMs += record.durationMs;
    if (record.durationMs > maxDurationMs) maxDurationMs = record.durationMs;
  }

  return {
    totalRequests,
    failedRequests,
    withoutTimeout,
    duplicateRequests,
    totalDurationMs: round1(totalDurationMs),
    avgDurationMs: totalRequests > 0 ? round1(totalDurationMs / totalRequests) : 0,
    maxDurationMs: round1(maxDurationMs),
  };
}

/**
 * Analyze recorded outbound `fetch` calls for production failure patterns.
 */
export function analyzeRecords(
  records: FetchRecord[],
  options: AnalyzeOptions = {},
): FetchBlackboxReport {
  const cfg: Required<AnalyzeOptions> = {
    requireTimeout: options.requireTimeout ?? DEFAULT_ANALYZE.requireTimeout,
    nPlusOneThreshold: options.nPlusOneThreshold ?? DEFAULT_ANALYZE.nPlusOneThreshold,
    nPlusOneWindowMs: options.nPlusOneWindowMs ?? DEFAULT_ANALYZE.nPlusOneWindowMs,
    retryStormThreshold: options.retryStormThreshold ?? DEFAULT_ANALYZE.retryStormThreshold,
    retryStormWindowMs: options.retryStormWindowMs ?? DEFAULT_ANALYZE.retryStormWindowMs,
    slowRequestMs: options.slowRequestMs ?? DEFAULT_ANALYZE.slowRequestMs,
    detectDuplicates: options.detectDuplicates ?? DEFAULT_ANALYZE.detectDuplicates,
  };
  const findings: FetchFinding[] = [];
  const grouped = groupByRoute(records);

  for (const [routeLabel, group] of grouped) {
    const first = group[0]!;
    const method = first.method;
    const route = first.routeKey;

    if (cfg.requireTimeout) {
      const missing = group.filter((r) => !r.hasTimeoutSignal);
      if (missing.length > 0) {
        findings.push({
          kind: 'missing-timeout',
          severity: 'error',
          route,
          method,
          count: missing.length,
          message: `${routeLabel} made ${missing.length} request(s) without an AbortSignal timeout.`,
          suggestion: 'Pass `{ signal: AbortSignal.timeout(5000) }` (or an AbortController signal) to prevent hung sockets.',
          samples: uniqueStrings(missing.map((r) => r.url)),
          callsites: uniqueStrings(missing.map((r) => r.callsite)),
        });
      }
    }

    const nPlusOneWindow = findLargestWindow(group, cfg.nPlusOneWindowMs);
    const distinctUrls = new Set(nPlusOneWindow.map((r) => r.url));
    if (
      nPlusOneWindow.length >= cfg.nPlusOneThreshold &&
      distinctUrls.size >= 2
    ) {
      findings.push({
        kind: 'n-plus-one',
        severity: 'error',
        route,
        method,
        count: nPlusOneWindow.length,
        message: `Possible N+1 HTTP loop on ${routeLabel}: ${nPlusOneWindow.length} calls to ${distinctUrls.size} distinct URLs within ${cfg.nPlusOneWindowMs}ms.`,
        suggestion: 'Batch these lookups into a bulk endpoint or coalesce them with a DataLoader / cache.',
        samples: uniqueStrings(nPlusOneWindow.map((r) => r.url)),
        callsites: uniqueStrings(nPlusOneWindow.map((r) => r.callsite)),
      });
    }

    if (cfg.detectDuplicates) {
      const duplicates = group.filter((r) => r.concurrentDuplicates > 0);
      if (duplicates.length > 0) {
        findings.push({
          kind: 'duplicate-inflight',
          severity: 'warn',
          route,
          method,
          count: duplicates.length,
          message: `${routeLabel} fired ${duplicates.length} duplicate concurrent in-flight request(s) to the exact same URL.`,
          suggestion: 'Deduplicate concurrent identical GET/HEAD requests by sharing the in-flight Promise.',
          samples: uniqueStrings(duplicates.map((r) => r.url)),
          callsites: uniqueStrings(duplicates.map((r) => r.callsite)),
        });
      }
    }

    const failures = group.filter(isRetryableFailure);
    const stormWindow = findLargestWindow(failures, cfg.retryStormWindowMs);
    if (stormWindow.length >= cfg.retryStormThreshold) {
      const avgGapMs = computeAverageGapMs(stormWindow);
      findings.push({
        kind: 'retry-storm',
        severity: 'error',
        route,
        method,
        count: stormWindow.length,
        message: `Retry storm on ${routeLabel}: ${stormWindow.length} failed calls within ${cfg.retryStormWindowMs}ms (avg gap ${avgGapMs}ms).`,
        suggestion: 'Add exponential backoff with randomized jitter, a max retry cap, or a circuit breaker.',
        samples: uniqueStrings(stormWindow.map((r) => `${r.status ?? 'ERR'} ${r.url}`)),
        callsites: uniqueStrings(stormWindow.map((r) => r.callsite)),
      });
    }

    const slow = group.filter((r) => r.durationMs >= cfg.slowRequestMs);
    if (slow.length > 0) {
      const slowest = Math.max(...slow.map((r) => r.durationMs));
      findings.push({
        kind: 'slow-request',
        severity: 'warn',
        route,
        method,
        count: slow.length,
        message: `${routeLabel} had ${slow.length} slow request(s) >= ${cfg.slowRequestMs}ms (max ${round1(slowest)}ms).`,
        suggestion: 'Check upstream latency, add caching, or tighten your timeout budget.',
        samples: uniqueStrings(slow.map((r) => `${round1(r.durationMs)}ms ${r.url}`)),
        callsites: uniqueStrings(slow.map((r) => r.callsite)),
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    summary: buildSummary(records),
    findings,
    records: [...records],
  };
}

/**
 * Format a `FetchBlackboxReport` into a readable text report suitable for CI logs and terminals.
 */
export function formatReport(report: FetchBlackboxReport): string {
  const { summary, findings } = report;
  const lines: string[] = [
    `fetch-blackbox report (${summary.totalRequests} request(s), ${summary.failedRequests} failed, avg ${summary.avgDurationMs}ms, max ${summary.maxDurationMs}ms)`,
  ];

  if (findings.length === 0) {
    lines.push('No issues detected.');
    return lines.join('\n');
  }

  lines.push(`Detected ${findings.length} issue(s):`);
  for (const finding of findings) {
    const tag = finding.severity.toUpperCase();
    lines.push(`  [${tag}] (${finding.kind}) ${finding.message}`);
    lines.push(`    Fix: ${finding.suggestion}`);
    if (finding.samples.length > 0) {
      lines.push(`    Samples: ${finding.samples.join(', ')}`);
    }
    if (finding.callsites.length > 0) {
      lines.push(`    At: ${finding.callsites.join(' | ')}`);
    }
  }

  return lines.join('\n');
}
