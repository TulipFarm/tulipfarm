# `packages/access/` — Authorization Boundaries

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Invariants

- Source revalidation is a read, not task/account mutation admission. Do not acquire task mutation advisory locks or account write locks while traversing retained sources; mutation/execution boundaries retain their own serialization and fresh generation checks.
- A workflow read grant permits reading agent-step references embedded in that workflow definition. It does not grant access to the agent definition, agent invocation, task results, or workflow execution. Keep independent source-data checks, run audiences and result withholding intact.
- Test database authorization using the restricted workspace runtime role, including GRANT coverage for every new runtime table or column.
