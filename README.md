# `fetch-blackbox`

[![npm version](https://img.shields.io/npm/v/fetch-blackbox)](https://www.npmjs.com/package/fetch-blackbox)
[![CI](https://github.com/Anubhavguptabhaya/fetch-blackbox/actions/workflows/ci.yml/badge.svg)](https://github.com/Anubhavguptabhaya/fetch-blackbox/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)

Zero-dependency outbound `fetch` flight recorder for Node.js. Drop it into dev servers or integration tests to automatically catch the silent HTTP bugs that cause production outages:

- **Missing timeouts (`missing-timeout`)** — flags `fetch()` calls without an `AbortSignal` timeout.
- **N+1 HTTP loops (`n-plus-one`)** — collapses dynamic IDs (`/users/123`, UUIDs, ObjectIds, opaque tokens -> `/users/:id`) and catches bursty loops.
- **Duplicate concurrent fetches (`duplicate-inflight`)** — catches simultaneous identical `GET`/`HEAD` requests missing request coalescing.
- **Retry storms (`retry-storm`)** — catches rapid repeated `5xx`, `429`, or network failures within a short window and reports the average gap between retries.
- **Slow requests (`slow-request`)** — flags calls exceeding your latency budget.

## Install

```bash
npm install fetch-blackbox
```

Requires Node.js 18+ (uses native `fetch` and `URL` with **zero runtime dependencies**).

## Quick Start

### Wrap a Handler or Integration Test (Recommended)

```ts
import { withFetchBlackbox } from 'fetch-blackbox';

const { result, report } = await withFetchBlackbox(async (box) => {
  const data = await runCheckoutHandler();
  box.assertClean(); // Throws FetchBlackboxError with a formatted summary
  return data;
});
```

### Persistent Recorder (Dev Mode / Custom Scope)

```ts
import { createFetchBlackbox } from 'fetch-blackbox';

const box = createFetchBlackbox({
  nPlusOneThreshold: 5,
  retryStormThreshold: 3,
  slowRequestMs: 1000,
  ignoreHosts: ['localhost:5432'],
  onFinding: (finding) => console.warn(`[${finding.kind}] ${finding.message}`),
});

// Your application code runs unchanged
await fetch('https://api.example.com/users/1');

console.log(box.formatReport());
box.destroy(); // Restores original globalThis.fetch
```

### Sample Output

```text
fetch-blackbox report (10 request(s), 3 failed, avg 25.4ms, max 27ms)
Detected 4 issue(s):
  [ERROR] (missing-timeout) GET https://api.example.com/users/:id/orders made 5 request(s) without an AbortSignal timeout.
    Fix: Pass `{ signal: AbortSignal.timeout(5000) }` (or an AbortController signal) to prevent hung sockets.
  [ERROR] (n-plus-one) Possible N+1 HTTP loop on GET https://api.example.com/users/:id/orders: 5 calls to 5 distinct URLs within 5000ms.
    Fix: Batch these lookups into a bulk endpoint or coalesce them with a DataLoader / cache.
  [WARN] (duplicate-inflight) GET https://api.example.com/profile fired 1 duplicate concurrent in-flight request(s) to the exact same URL.
    Fix: Deduplicate concurrent identical GET/HEAD requests by sharing the in-flight Promise.
  [ERROR] (retry-storm) Retry storm on POST https://payments.example.com/charge: 3 failed calls within 5000ms (avg gap 25.5ms).
    Fix: Add exponential backoff with randomized jitter, a max retry cap, or a circuit breaker.
```

## Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `patchGlobal` | `boolean` | `true` | Automatically patch `globalThis.fetch` |
| `fetchImpl` | `FetchLike` | `globalThis.fetch` | Custom fetch implementation to wrap |
| `requireTimeout` | `boolean` | `true` | Flag calls without `AbortSignal` |
| `nPlusOneThreshold` | `number` | `5` | Minimum route calls in window to flag N+1 |
| `nPlusOneWindowMs` | `number` | `5000` | Window size (ms) for N+1 detection |
| `retryStormThreshold` | `number` | `3` | Minimum failed calls in window to flag retry storm |
| `retryStormWindowMs` | `number` | `5000` | Window size (ms) for retry-storm detection |
| `slowRequestMs` | `number` | `1000` | Latency threshold (ms) for slow requests |
| `detectDuplicates` | `boolean` | `true` | Flag concurrent identical `GET`/`HEAD` requests |
| `captureCallsite` | `boolean` | `true` | Include caller stack frame in findings |
| `maxRecords` | `number` | `500` | Ring-buffer limit for stored records |
| `ignoreHosts` | `(string \| RegExp)[]` | `[]` | Skip recording matching hostnames |
| `ignoreUrls` | `(string \| RegExp)[]` | `[]` | Skip recording matching URLs |
| `failOn` | `FindingKind[]` | `['missing-timeout', 'n-plus-one', 'retry-storm', 'duplicate-inflight']` | Kinds that make `assertClean()` throw |
| `onFinding` | `(finding: FetchFinding) => void` | `undefined` | Real-time callback per unique finding |

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
node examples/demo.mjs
```

## Vitest / Jest CI Guard

```ts
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFetchBlackbox, type FetchBlackbox } from 'fetch-blackbox';

let box: FetchBlackbox;

beforeEach(() => {
  box = createFetchBlackbox({ failOn: ['missing-timeout', 'n-plus-one', 'retry-storm'] });
});

afterEach(() => {
  box.destroy();
});

it('makes resilient outbound HTTP calls', async () => {
  await runOrderService();
  expect(() => box.assertClean()).not.toThrow();
});
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE) © Anubhav Guptabhaya
