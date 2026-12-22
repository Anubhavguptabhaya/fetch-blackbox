import { createFetchBlackbox } from '../dist/index.js';

// Mock fetch so this demo runs offline without calling external services
const fakeFetch = async (url) => {
  await new Promise((resolve) => setTimeout(resolve, 25));
  if (String(url).includes('payments')) {
    return new Response('upstream down', { status: 503 });
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const box = createFetchBlackbox({
  patchGlobal: false,
  fetchImpl: fakeFetch,
  nPlusOneThreshold: 5,
  retryStormThreshold: 3,
});

// 1. Missing timeout + N+1 loop
for (let id = 1; id <= 5; id++) {
  await box.fetch(`https://api.example.com/users/${id}/orders`);
}

// 2. Duplicate concurrent in-flight GETs
await Promise.all([
  box.fetch('https://api.example.com/profile?id=42', { signal: AbortSignal.timeout(1000) }),
  box.fetch('https://api.example.com/profile?id=42', { signal: AbortSignal.timeout(1000) }),
]);

// 3. Retry storm against a failing endpoint
for (let attempt = 1; attempt <= 3; attempt++) {
  await box.fetch('https://payments.example.com/charge', {
    method: 'POST',
    signal: AbortSignal.timeout(1000),
  });
}

console.log(box.formatReport());
box.destroy();
