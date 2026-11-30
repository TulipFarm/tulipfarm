# `packages/workspace-storage` — Agent Guide

Owns isolated per-workspace Postgres schemas, runtime credentials, transaction helpers, and common
workspace migrations (`common/000N_*.sql`).

## Common Migration Rules

Every new migration file in `common/` (`000N_*.sql`) must keep compatibility metadata and tests in
sync:

1. **Numbering:** migration numbers must be strictly sequential with no gaps or duplicates
   (`tooling/check-migration-numbers.ts`, run by `pnpm lint`).
2. **Bump `commonCompatibility.maximum`:** update `commonCompatibility` in
   `src/runtime.ts` to match the new `common/` file count (or run
   `node tooling/bump-common-compatibility.ts`).
3. **Update pinned tests:** update stream-length assertions and stale `maximum` pins flagged by
   `tooling/check-compatibility-pins.test.ts` (run by `pnpm lint`).
4. **Behind-workspace safety:** a release starts new API/worker code _before_ `workspace-rollout`
   applies new common migrations to every workspace. Code reading a newly added table or column
   must tolerate a workspace that is one migration behind (no unhandled `42P01` / `42703`). CI's
   `behind-workspace` job enforces this.

## Verification

```sh
pnpm lint                                                     # migration numbers + compatibility pins
pnpm --filter @tulipfarm/workspace-storage test               # unit tests
```

For DB integration tests (requires `pnpm infra:up`):

```sh
pnpm exec turbo run build --filter=@tulipfarm/workspace-storage^...
TEST_ADMIN_DATABASE_URL=postgres://postgres:local-postgres@127.0.0.1:5432/postgres \
  pnpm --filter @tulipfarm/workspace-storage exec node --test --test-concurrency=1 test/integration/runtime.test.mjs
```
