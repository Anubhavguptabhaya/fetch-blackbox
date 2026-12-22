import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FetchBlackboxError,
  analyzeRecords,
  createFetchBlackbox,
  formatReport,
  normalizeUrl,
  withFetchBlackbox,
  type FetchLike,
} from './index';

function okResponse(status = 200): Response {
  return new Response(JSON.stringify({ ok: status < 400 }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createFakeClock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('normalizeUrl', () => {
  it('collapses numeric IDs, UUIDs, ObjectIds, and opaque tokens', () => {
    expect(normalizeUrl('https://api.example.com/users/12345/orders/99').routeKey).toBe(
      'https://api.example.com/users/:id/orders/:id',
    );
    expect(
      normalizeUrl('https://api.example.com/items/550e8400-e29b-41d4-a716-446655440000').routeKey,
    ).toBe('https://api.example.com/items/:uuid');
    expect(normalizeUrl('https://api.example.com/docs/507f1f77bcf86cd799439011').routeKey).toBe(
      'https://api.example.com/docs/:id',
    );
    expect(normalizeUrl('https://api.example.com/share/a1b2c3d4e5f6g7h8i9').routeKey).toBe(
      'https://api.example.com/share/:token',
    );
  });

  it('sorts query params for duplicate detection and handles URL / Request inputs', () => {
    const a = normalizeUrl(new URL('https://api.example.com/search?b=2&a=1'));
    const b = normalizeUrl(new Request('https://api.example.com/search?a=1&b=2'));
    expect(a.canonicalUrl).toBe(b.canonicalUrl);
    expect(a.routeKey).toBe('https://api.example.com/search');
  });

  it('supports relative URLs safely', () => {
    const info = normalizeUrl('/api/users/42?page=2');
    expect(info.origin).toBe('');
    expect(info.routeKey).toBe('/api/users/:id');
  });
});

describe('createFetchBlackbox', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('patches globalThis.fetch by default and restores it on destroy()', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    globalThis.fetch = mockFetch;

    const box = createFetchBlackbox();
    expect(globalThis.fetch).not.toBe(mockFetch);

    await fetch('https://api.example.com/health', { signal: AbortSignal.timeout(500) });
    expect(box.getRecords()).toHaveLength(1);

    box.destroy();
    expect(globalThis.fetch).toBe(mockFetch);
  });

  it('leaves globalThis.fetch untouched when patchGlobal is false', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({ patchGlobal: false, fetchImpl: mockFetch });

    expect(globalThis.fetch).toBe(originalFetch);
    await box.fetch('https://api.example.com/ping', { signal: AbortSignal.timeout(500) });
    expect(box.getRecords()).toHaveLength(1);
    box.destroy();
  });

  it('flags missing AbortSignal timeouts and passes requests with signal', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({ patchGlobal: false, fetchImpl: mockFetch });

    await box.fetch('https://api.example.com/no-timeout');
    await box.fetch('https://api.example.com/with-timeout', {
      signal: AbortSignal.timeout(2000),
    });

    const report = box.report();
    expect(report.summary.withoutTimeout).toBe(1);
    const missing = report.findings.filter((f) => f.kind === 'missing-timeout');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.route).toBe('https://api.example.com/no-timeout');
    box.destroy();
  });

  it('detects N+1 HTTP loops across distinct normalized IDs within window', async () => {
    const clock = createFakeClock();
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      now: clock.now,
      nPlusOneThreshold: 5,
      nPlusOneWindowMs: 2000,
    });

    for (let id = 1; id <= 5; id++) {
      await box.fetch(`https://api.example.com/users/${id}/orders`, {
        signal: AbortSignal.timeout(1000),
      });
      clock.advance(50);
    }

    const nPlusOne = box.report().findings.filter((f) => f.kind === 'n-plus-one');
    expect(nPlusOne).toHaveLength(1);
    expect(nPlusOne[0]!.count).toBe(5);
    expect(nPlusOne[0]!.route).toBe('https://api.example.com/users/:id/orders');
    box.destroy();
  });

  it('does not flag repeated calls to the exact same URL as N+1', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      nPlusOneThreshold: 3,
    });

    for (let i = 0; i < 4; i++) {
      await box.fetch('https://api.example.com/config', {
        signal: AbortSignal.timeout(1000),
      });
    }

    expect(box.report().findings.filter((f) => f.kind === 'n-plus-one')).toHaveLength(0);
    box.destroy();
  });

  it('detects duplicate concurrent in-flight GET requests and ignores POST mutations', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const mockFetch = vi.fn<FetchLike>(async () => {
      await gate;
      return okResponse(200);
    });

    const box = createFetchBlackbox({ patchGlobal: false, fetchImpl: mockFetch });

    const p1 = box.fetch('https://api.example.com/profile?tab=main&v=1', {
      signal: AbortSignal.timeout(1000),
    });
    const p2 = box.fetch('https://api.example.com/profile?v=1&tab=main', {
      signal: AbortSignal.timeout(1000),
    });
    const p3 = box.fetch('https://api.example.com/events', {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
    });
    const p4 = box.fetch('https://api.example.com/events', {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
    });

    release();
    await Promise.all([p1, p2, p3, p4]);

    const dupes = box.report().findings.filter((f) => f.kind === 'duplicate-inflight');
    expect(dupes).toHaveLength(1);
    expect(dupes[0]!.route).toBe('https://api.example.com/profile');
    box.destroy();
  });

  it('detects retry storms on 5xx, 429, and network errors', async () => {
    const clock = createFakeClock();
    let attempt = 0;
    const mockFetch = vi.fn<FetchLike>(async () => {
      attempt++;
      if (attempt === 1) return okResponse(503);
      if (attempt === 2) return okResponse(429);
      throw new Error('ECONNRESET');
    });

    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      now: clock.now,
      retryStormThreshold: 3,
      retryStormWindowMs: 2000,
    });

    await box.fetch('https://payments.example.com/charge', {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
    });
    clock.advance(100);
    await box.fetch('https://payments.example.com/charge', {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
    });
    clock.advance(150);
    await expect(
      box.fetch('https://payments.example.com/charge', {
        method: 'POST',
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow('ECONNRESET');

    const storms = box.report().findings.filter((f) => f.kind === 'retry-storm');
    expect(storms).toHaveLength(1);
    expect(storms[0]!.count).toBe(3);
    expect(storms[0]!.message).toContain('avg gap 125ms');
    box.destroy();
  });

  it('ignores 404 client errors when checking for retry storms', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(404));
    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      retryStormThreshold: 3,
    });

    for (let i = 0; i < 4; i++) {
      await box.fetch(`https://api.example.com/users/${i}`, {
        signal: AbortSignal.timeout(1000),
      });
    }

    expect(box.report().findings.filter((f) => f.kind === 'retry-storm')).toHaveLength(0);
    box.destroy();
  });

  it('flags slow requests using configured threshold', async () => {
    const clock = createFakeClock();
    const mockFetch = vi.fn<FetchLike>(async () => {
      clock.advance(1450);
      return okResponse(200);
    });

    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      now: clock.now,
      slowRequestMs: 1000,
    });

    await box.fetch('https://api.example.com/report', {
      signal: AbortSignal.timeout(5000),
    });

    const slow = box.report().findings.filter((f) => f.kind === 'slow-request');
    expect(slow).toHaveLength(1);
    expect(slow[0]!.message).toContain('1450ms');
    box.destroy();
  });

  it('respects ignoreHosts, ignoreUrls, and maxRecords ring buffer', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      ignoreHosts: ['localhost:3000'],
      ignoreUrls: ['/metrics'],
      maxRecords: 2,
    });

    await box.fetch('http://localhost:3000/health');
    await box.fetch('https://api.example.com/metrics');
    await box.fetch('https://api.example.com/a', { signal: AbortSignal.timeout(500) });
    await box.fetch('https://api.example.com/b', { signal: AbortSignal.timeout(500) });
    await box.fetch('https://api.example.com/c', { signal: AbortSignal.timeout(500) });

    const recorded = box.getRecords();
    expect(recorded.map((r) => r.normalizedPath)).toEqual(['/b', '/c']);
    box.destroy();
  });

  it('emits real-time findings once per route/kind via onFinding', async () => {
    const onFinding = vi.fn();
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({
      patchGlobal: false,
      fetchImpl: mockFetch,
      onFinding,
    });

    await box.fetch('https://api.example.com/unsafe');
    await box.fetch('https://api.example.com/unsafe');

    expect(onFinding).toHaveBeenCalledTimes(1);
    expect(onFinding.mock.calls[0]![0].kind).toBe('missing-timeout');

    box.reset();
    await box.fetch('https://api.example.com/unsafe');
    expect(onFinding).toHaveBeenCalledTimes(2);
    box.destroy();
  });

  it('throws FetchBlackboxError in assertClean() and formats readable reports', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    const box = createFetchBlackbox({ patchGlobal: false, fetchImpl: mockFetch });

    await box.fetch('https://api.example.com/clean', { signal: AbortSignal.timeout(500) });
    expect(() => box.assertClean()).not.toThrow();
    expect(box.formatReport()).toContain('No issues detected.');

    await box.fetch('https://api.example.com/no-timeout');
    expect(() => box.assertClean()).toThrow(FetchBlackboxError);
    expect(() => box.assertClean(['n-plus-one'])).not.toThrow();

    const text = formatReport(analyzeRecords(box.getRecords()));
    expect(text).toContain('missing-timeout');
    expect(text).toContain('AbortSignal.timeout');
    box.destroy();
  });

  it('withFetchBlackbox always destroys even when callback throws', async () => {
    const mockFetch = vi.fn<FetchLike>(async () => okResponse(200));
    globalThis.fetch = mockFetch;

    await expect(
      withFetchBlackbox(async () => {
        await fetch('https://api.example.com/boom');
        throw new Error('handler exploded');
      }),
    ).rejects.toThrow('handler exploded');

    expect(globalThis.fetch).toBe(mockFetch);
  });
});
