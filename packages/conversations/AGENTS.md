# `packages/conversations/` — Conversation Runtime & Tool Boundaries

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Reliability Invariants

- **Capability-first discovery:** preload effective table capabilities and assignable granting teams before authoring. Refresh current context and version guards before one repair attempt; never guess grants, widen authority, or bypass a denial.
- **Repairable tool failures:** route execution failures through `src/tool-errors.ts` (`repairableToolFailure`) and the `@tulipfarm/access` taxonomy (`toolFailure`, `ToolExecutionError`): `NotFound`, `Denied`, `Validation`, `Conflict`, `Retryable`. Preserve typed domain contracts and safe repair instructions. Never return `storage-fault`, raw exception messages, or stringified unknown errors to the model. Unknown faults remain safe failures, not permission denials; log structured diagnostics internally. Never retry a write without checking its outcome and preserving idempotency.
- **Lock-free reads:** source revalidation is not mutation admission. Reads must not take task/account write locks or exclusive authorization locks. Callback transaction helpers require an explicit lock mode; only membership, team and grant changes use authorization `write`. Preserve `transactionBound`; only the outer transaction owner may roll back and retry deferred remote checks.
- **SQL relation safety:** reference migration-defined `tf_*` tables/views, never guessed relation names. On current workspaces, PostgreSQL class `42` defects are programming/schema failures, not schema-pending or opaque storage faults. Preserve structured SQLSTATE diagnostics internally, never raw class `22` user values. Add real-Postgres coverage for changed SQL; keep Rust and TypeScript behavior aligned.

## Verification

`pnpm lint:repo` runs the tool-error boundary, authorization-lock and SQL-relation guards; `pnpm lint` includes the same checks. Add rejection and acceptance fixtures in `tooling/*.test.ts` when changing these rules.

Run focused runtime tests with `pnpm --filter @tulipfarm/conversations test`; DB-backed suites use `pnpm --filter @tulipfarm/conversations test:integration`.
