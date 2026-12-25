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

## Workspace Audit Retention

The storage worker uses the provisioning pool to purge expired `tf_audit_history` rows from ready workspaces with migration 0189 installed. The sweep starts immediately, pages through 100 workspaces at a time, and deletes up to 1,000 rows per workspace per pass. It waits one second after a full batch or one minute when caught up. The 24-hour deletion target applies only to history, never to `tf_audit_events` or other source records. Keep the purge cutoff aligned with the API: use the later of the rolling retention cutoff and `expired_before`.

Named-task MCP decisions, policy approvals, claims, receipts and reconciliations are captured atomically with their source records. A claim relies on the source approval, never on its audit record: the action may have been approved before 0189 or its record may have expired. If a receipt cannot be saved after sending, preserve the claim: recovery records `outcome-unknown` after its deadline and never redispatches the action. Reconciliation records a separate observation without rewriting the receipt.

## Scheduled Audit Delivery

Admins create a workspace-owned signing secret under `/workspaces/:workspaceId/audit/delivery-secrets`. Its authenticated envelope binds the workspace, secret ID, HTTPS origin, region, bucket and prefix. Listing returns only IDs and destinations. Removing an admin does not revoke it. Deleting an active secret disables delivery. `PUT /workspaces/:workspaceId/audit/delivery` accepts `secretId`, `cadence` (`hourly` by default or `daily`) and optional `includeRetained`. GET returns status; DELETE disables the schedule. New destinations exclude history visible at activation unless backfill is requested. Rotation at the same destination preserves progress.

The ordinary worker scans every minute. Keep per-event delivery marks and the activation snapshot: timestamps alone skip late commits. Batches contain at most 1,000 retained events. The worker rechecks the lease and retention after public DNS resolution and before dispatch, without keeping SQL locks through provider I/O. An already dispatched request cannot be recalled. The destination must support conditional PUT and HEAD for recovery. Retries reuse the same object key and verify digest metadata on conflicts. Expiring history cascades to local marks only, never to delivered objects.

For isolated local S3 verification only, set `NODE_ENV=development` and `TULIPFARM_AUDIT_TEST_S3_PORT=9000` on both API and core worker, with the same disposable integration keyring. The port must be a canonical decimal number from 1024 through 65535. Only the exact origin `http://127.0.0.1:9000` is added for that configuration. Use a loopback-bound bucket and disposable signing credentials. The first local batch is due upon activation, then follows the configured cadence. The worker connects directly without DNS or redirects. Public destinations retain the usual validation and schedule. Revoke the test secret before removing the port setting.

## Adding a Common Workspace Migration

1. Add `common/NNNN_lowercase_name.sql` using the next sequential 4-digit number (`tooling/check-migration-numbers.ts` rejects gaps, duplicates, or non-lowercase names).
2. Bump `commonCompatibility.maximum` in `src/runtime.ts` (or use `node tooling/bump-common-compatibility.ts`).
3. Update stream-length assertions and any stale maximum pins across the repo — `tooling/check-compatibility-pins.test.ts` (run by `pnpm lint`) fails on any unallowlisted lower maximum. Do not alter explicitly allowlisted historical streams.
4. Keep migrations idempotent/forward-only and compatible with rolling deployments across `apps/api` and `apps/worker`.
5. Every new table or column used by runtime code needs explicit runtime-role GRANT coverage. Exercise the actual SELECT/INSERT/UPDATE path through a non-admin workspace runtime login; owner/admin fixtures cannot detect missing column grants.

## Locking Invariants

- GET/read paths and source revalidation must not acquire task mutation locks or conflicting account/row write locks. Keep mutation serialization at the owning command or execution boundary, not in recursive source reads.
- On write paths that touch multiple locked entities in one transaction, acquire locks in canonical order (`task → account → selection`) so concurrent mutations cannot invert lock acquisition and deadlock (`40P01`).
- Resolve remote source authorization outside database transactions, then revalidate current membership, selection and generation before exposing results. Never hold database locks across provider IO.

## Verification

```sh
pnpm --filter @tulipfarm/workspace-storage test
pnpm --filter @tulipfarm/workspace-storage test:integration
node tooling/check-migration-numbers.ts
node --test tooling/check-compatibility-pins.test.ts
```

Integration tests require local Compose Postgres (`TEST_ADMIN_DATABASE_URL`).
