# Durable state, migrations, and concurrency guarantees

## Workflow scheduling and table-step atomicity

Database time and shared workspace authorization-lock ordering govern workflow
scheduling. One-shot (`once`) triggers never refire after execution, while
polling schedules restart from current database time. A workflow table step's
row writes and execution receipt commit atomically under the workflow
authorization lock.

## App release serialization and recoverable saves

App release transitions serialize on app-row locks paired with monotonic
operation generations so only the newest admitted operation can switch the live
release, even if an earlier operation finishes later. App file saves persist
the bundle to object storage before recording the commit in Postgres, ensuring
every acknowledged save is restorable while a crash before commit leaves only
an unreferenced object.

## Rotating credentials and external provisioning

Refreshing rotating GitHub OAuth tokens holds the account row lock and commits
the refreshed token separately from deferred source checks so a downstream
rollback cannot undo token rotation. Hosted workspace MCP provisioning builds
and starts sandboxes outside short database transactions, then publishes only
if the sandbox inputs are still current.

## Extension and legacy migrations

Extension migrations run in their own schema and migration ledger; TulipFarm's
core migration ledger never records them. The legacy reset fence is deferred
because queued events block `ALTER TABLE` after an `UPDATE` within a migration.
