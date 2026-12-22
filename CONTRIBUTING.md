# Contributing to `fetch-blackbox`

Thanks for helping catch silent outbound HTTP bugs!

## Local Setup

Requires Node.js 18+ (22+ recommended).

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Making Changes

1. Create a branch (`feat/...` or `fix/...`).
2. Add or update unit tests in `src/index.test.ts`.
3. Keep runtime dependencies at zero.
4. Ensure `npm run typecheck`, `npm test`, and `npm run build` pass.
5. Open a pull request describing *what* changed and *why*.

## Commit Style

Use concise [Conventional Commits](https://www.conventionalcommits.org/), e.g.:
- `feat: detect large uncached JSON responses`
- `fix: preserve custom host header in normalized route keys`
- `docs: add Express middleware recipe`
