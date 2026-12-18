# `packages/tables/` — Table Mutation Reliability

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Invariants

- Validate proposal input before any write. `owningTeamId` is required even for a member with exactly one team; never infer authority from membership or choose an owning team silently.
- Creation requires `table.create` on the existing owning team. Schema changes require read and schema-management permissions, with fresh authorization and revision checks at proposal, approval, publication, and execution.
- Display labels are not identities. Repeated table titles receive distinct, serialized permanent names; repeated field labels remain valid, but field IDs and unique-key identities must be distinct.
- Map PostgreSQL uniqueness and reference races to repairable conflicts, and invalid values or constraints to validation failures. Preserve rollback, idempotency keys, and version guards; never retry a write blindly or convert database privilege defects into permission grants.
- Apply contention waits without recording a failed proposal. Other failures persist a safe, specific receipt code. Programming/schema defects use `table-schema-unavailable`, not `storage-fault`; log SQLSTATE and class-42 diagnostics without logging raw class-22 user values.
- Regression tests must use restricted runtime and maintenance roles against real workspace migrations, covering create, publish, inspect, schema changes, and row write/read for admins and authorized non-admin members.

## Verification

Build dependencies with `pnpm exec turbo run build --filter=@tulipfarm/api^...`, then run `pnpm --filter @tulipfarm/tables test` and the affected `test/integration/*.test.ts` files with `pnpm test:files`. API table routes live in `apps/api/src/table-changes.ts`.
