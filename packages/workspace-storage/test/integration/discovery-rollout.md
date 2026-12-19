# Discovery and rollout follow-up

## Discovery limits

Rust [`Store::list`](../../../../crates/tulipfarm-workspaces/src/lib.rs) reads
ready candidates ordered by name and ID. It rejects more than 1,000 candidates
and checks live membership in batches of four without taking the authorization
lock. Failed checks reject the whole list. The 30-second budget is checked
between batches and after the last batch, not a hard HTTP timeout.

[`workspace-discovery.integration.ts`](../../../../apps/api/test/workspace-discovery.integration.ts)
exercises Rust over HTTP with restricted registry and runtime logins. CI runs
the eight-workspace case. The full command also checks 102 and 200 candidates.
For the large case, give Docker PostgreSQL 1 GiB of shared memory (`--shm-size=1g`).

## Rollout failure behavior

[`rolloutCommonMigrations`](../../src/migrations.ts) waits for every worker to settle
and close its integration before it throws an `AggregateError` containing worker
failures. Healthy siblings finish their queued work. The controller closes afterward.
Completed workspace transactions and their progress rows remain committed.

A failed integration attempt has no workspace progress row. If an integration terminates
after a `pending` row is written, the same integration cannot record `failed`. That
row remains `pending`, with no incremented attempt, while committed siblings retain
`applied`. The rollout rejects, so callers must not interpret those rows as a successful
whole rollout. A later rollout can revisit them. Callback failures also reject after
draining, even when the workspace migration has already committed.

[`rollout-draining.test.ts`](rollout-draining.test.ts) exercises multiple callback
failures, integration rejection, and an intentionally terminated PostgreSQL backend
with delayed sibling migrations. The termination is a controlled failure fixture.
It does not explain the separate integration termination reported by the capacity run.

## Local verification command

Build dependencies with `pnpm exec turbo run build --filter=@tulipfarm/api^...`.
Use the disposable local database URL described in
[development](../../../../DEVELOPMENT.md), then run:

```sh
cargo build --locked -p tulipfarm-api
node --test --test-concurrency=1 apps/api/test/workspace-discovery.integration.ts packages/workspace-storage/test/integration/rollout-draining.test.ts packages/workspace-storage/test/integration/rollout.test.ts
pnpm check
```
