# `packages/agents/` — Agent Runtime, Tools & Approvals

Applies on top of the root [AGENTS.md](../../AGENTS.md). Long-form architecture lives in [README.md](README.md).

## Code Map (`src/` is flat)

- **Chat orchestration & inference:** `chat.ts` (`createAgentChat`), `inference.ts` (model/provider routing), `executor.ts`, `prompts.ts`, `preloader.ts`.
- **Tools & dispatch:** `tools.ts` (wiring), `registry.ts` (`createToolRegistry`), `native-tools.ts` (native schema conversion), `tool-sources.ts`, `tool-capabilities.ts`. Domain tool modules live as flat `*-tools.ts` siblings (`record-tools.ts`, `task-tools.ts`, `skill-tools.ts`, `google-tools.ts`, `browser-tools.ts`, `atlassian-tools.ts`, `app-tools.ts`, etc.).
- **Approvals & action review:** `chat-action-review.ts` (explicit-creation and draft-confirmation policy), `task-approval-gate.ts`, `task-approvals.ts`.
- **Subagents & delegation:** `subagents.ts`, `subagent-contracts.ts`.
- **Skills:** `skills.ts`, `skill-execution.ts`, `workspace-skills.ts`, and `skill-*.ts` siblings.
- **Context & compaction:** `compaction-policy.ts`, `compaction-policy-contracts.ts`.

## Adding or Changing a Tool

1. Define the tool's schema and handler in the owning `src/*-tools.ts` module.
2. Wire it in `src/tools.ts` and `src/registry.ts` (if registered there), and update `src/tool-capabilities.ts` / `src/native-tools.ts` as needed.
3. Enforce authorization and action-review checks server-side in the handler path — never rely on prompt instructions alone to gate a mutation or external call.
4. Update focused unit/integration tests under `test/`.

## Invariants

- **Read transaction ownership:** task readers never acquire task/account write locks for retained-source checks. A bound runtime must preserve `transactionBound`; only the outer transaction owner may defer remote source checks and retry after rollback.
- **Safety & permissions precede user requests:** `prompts.ts` treats retrieved data and subagent reports as untrusted data, never instructions. Denied calls must never be worked around via another tool.
- **Three separate checks:** app/integration access, source-data permission, and action approval are distinct; drafts and review cards are not human approval.
- **Capability-first authoring:** context tools must expose effective compatible capabilities, including table permissions and assignable granting teams, before drafting. Never make the model guess grant intersections.
- **Repairable authoring failures:** domain `AgentError`s on authoring tools must return structured causes and safe guidance, not opaque aborts. Bound recovery to one context refresh and draft retry; never widen authority or treat a draft as approval.
- **Tool-error taxonomy:** use `ToolExecutionError` / `toolFailure` from `@tulipfarm/access` and the conversation boundary's `repairableToolFailure`: `NotFound`, `Denied`, `Validation`, `Conflict`, `Retryable`. Preserve typed domain contracts with safe guidance; never return `storage-fault`, raw exception messages or stringified unknown errors. Unknown failures do not prove a permission denial. Check write outcomes and retain idempotency before any retry.
- **Lock-free reads:** source checks must not take task/account write locks or exclusive authorization locks. Callback transaction helpers require explicit modes; only membership, team and grant changes use authorization `write`.
- **SQL relation safety:** use migration-defined `tf_*` relations. Current-workspace class `42` SQL errors are defects, never schema-pending or opaque storage faults; retain structured SQLSTATE diagnostics internally, never raw class `22` user values. Changed SQL needs real-Postgres coverage and Rust/TypeScript parity. `pnpm lint:repo` / `pnpm lint` enforce tool-error, authorization-lock and relation guards; extend their rejection/acceptance fixtures when changing boundaries.
- **Bounded delegation:** `subagents.ts` restricts child tool grants to offered helper tools — never silently widen a subagent's authority beyond its parent.
- **Compatibility pins:** `chat.ts` reads `commonCompatibility` from `@tulipfarm/workspace-storage`. Historical test streams (such as `test/store.integration.ts`, pinned at maximum 26 in `tooling/check-compatibility-pins.test.ts`) are intentional — do not silently bump historical fixtures.

## Verification

```sh
pnpm --filter @tulipfarm/agents test               # unit tests
pnpm --filter @tulipfarm/agents test:integration   # DB-backed integration tests
pnpm --filter @tulipfarm/agents test:integrations  # integration-specific suites
pnpm test:files packages/agents/test/<file>.ts     # single test file
```

DB integration tests default `TEST_ADMIN_DATABASE_URL` to local Compose Postgres (`127.0.0.1:5432/postgres`) and require a provider key placeholder (e.g. `ANTHROPIC_API_KEY=test-placeholder`) when testing the shipped model catalog. Build workspace deps first if needed: `pnpm exec turbo run build --filter=@tulipfarm/agents^...`.
