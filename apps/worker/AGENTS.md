# `apps/worker/` — Temporal Workers, Workflows & Activities

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Code Map (`src/` is flat)

- `src/worker.ts` — main Temporal worker process entry point (loads `@tulipfarm/extensions`).
- `apps/storage-worker-rs` — Rust storage/background maintenance worker (`dev:storage`).
- `src/workflows.ts`, `src/activities.ts` — core Temporal workflows and activities.
- `src/conversation-workflows.ts`, `src/conversation-activities.ts` — chat turn and conversation execution.
- `src/knowledge-*-workflows.ts`, `src/knowledge-*-activities.ts` — knowledge ingestion and indexing pipelines.
- `src/recommendation-workflows.ts`, `src/recommendation-activities.ts`, `src/recommendation-operations.ts` — scheduled recommendation jobs (`pnpm recommendations:operate`).
- `src/agent-composition.ts`, `src/slack-composition.ts`, `src/workspace-mcp-composition.ts` — runtime dependency wiring for activities.
- `scripts/bundle-workflows.ts` — builds the Temporal workflow bundle during `pnpm build`.

## Invariants

- **Workflow vs activity boundary:** Temporal workflow files (`*-workflows.ts`) must remain deterministic — keep all I/O, DB access, HTTP calls, and secret decryption inside `*-activities.ts`.
- **Secret decryption home:** `apps/worker` is the only app permitted to import `@tulipfarm/secrets/send`.
- **Bundle after workflow edits:** Temporal executes the bundled workflow artifact produced by `scripts/bundle-workflows.ts`; rebuild `@tulipfarm/worker` before running worker integration tests.
- **Coding work outlives its worker:** wrap an activity that runs a coding job in `resumable(...)` (`src/resumable-activity.ts`) and use `resumableRetry` in its workflow. The job keeps running when the worker shuts down, and the next attempt reattaches to it. Destroy the machine through `resume.onEnd(...)`, so it goes only after the result is saved, or the run failed or was stopped.
- **Extension parity:** wire optional hosted slots (billing, Spawnbox execution, MCP/app/browser hosts, hooks) through `@tulipfarm/extensions` so OSS works with no extensions set.

## Verification

```sh
pnpm --filter @tulipfarm/worker build             # compiles TS and bundles workflows
pnpm --filter @tulipfarm/worker test              # unit tests
pnpm --filter @tulipfarm/worker test:integration  # integration tests
pnpm --filter @tulipfarm/worker test:composition  # composition wiring tests
pnpm --filter @tulipfarm/worker test:agents       # worker agent suites
```
