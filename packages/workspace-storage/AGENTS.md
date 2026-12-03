# `packages/workspace-storage/` — Workspace Persistence & Common Migrations

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Code Map

- `common/0001_baseline.sql` … `common/NNNN_<name>.sql` — per-workspace Postgres schema migrations (`common/LATEST` tracks the current head).
- `src/runtime.ts` — exports `commonCompatibility = Object.freeze({ minimum, maximum })` and workspace runtime lifecycle.
- `src/migrations.ts` — workspace migration runner.
- `src/provisioning.ts` — workspace schema provisioning.
- `src/transactions.ts` — workspace-scoped transaction helpers.
- `src/action-review.ts` — workspace action-review policy persistence (`legacy` vs current modes).
- `test/integration/` — Postgres-backed rollout and compatibility integration tests.

## Adding a Common Workspace Migration

1. Add `common/NNNN_lowercase_name.sql` using the next sequential 4-digit number (`tooling/check-migration-numbers.ts` rejects gaps, duplicates, or non-lowercase names).
2. Bump `commonCompatibility.maximum` in `src/runtime.ts` (or use `node tooling/bump-common-compatibility.ts`).
3. Update stream-length assertions and any stale maximum pins across the repo — `tooling/check-compatibility-pins.test.ts` (run by `pnpm lint`) fails on any unallowlisted lower maximum. Do not alter explicitly allowlisted historical streams.
4. Keep migrations idempotent/forward-only and compatible with rolling deployments across `apps/api` and `apps/worker`.

## Verification

```sh
pnpm --filter @tulipfarm/workspace-storage test
pnpm --filter @tulipfarm/workspace-storage test:integration
node tooling/check-migration-numbers.ts
node --test tooling/check-compatibility-pins.test.ts
```

Integration tests require local Compose Postgres (`TEST_ADMIN_DATABASE_URL`).
