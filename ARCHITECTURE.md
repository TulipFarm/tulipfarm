# TulipFarm Architecture

TulipFarm is an open-source operations platform where people describe business operations in chat
and agents build and run records (tables), knowledge, skills, and durable workflows within explicit
permissions.

## System Topology

```text
Browser (apps/web, Vite + React + Sprout)
   │  HTTPS / SSE / WS
   ▼
apps/gateway (Rust Axum reverse proxy, public app/preview routing)
   │
   ▼
apps/api-rs (Rust Axum HTTP API, Better Auth compatible, port 3001)
   ├──▶ PostgreSQL + pgvector
   │      ├── app schema (users, sessions, workspaces, memberships, billing/subscriptions)
   │      └── per-workspace isolated schemas (tables, rows, chats, agents, skills, workflows)
   ├──▶ Keep (personal memory, Knowledge search, compacted chat recall, port 7357)
   ├──▶ Object Storage (S3 / RustFS: uploaded files, soul artifacts, port 9000)
   └──▶ Temporal (durable workflows, agent runs, background jobs, port 7233)
          ├──▶ apps/worker-rs        (Rust unified multi-queue Temporal worker)
          ├──▶ apps/storage-worker   (Rust isolated DDL/migration worker)
          ├──▶ apps/render-worker    (Node/Playwright document & chart render worker)
          └──▶ apps/browser-host     (Node/Playwright browser automation host, port 3010)
```

## Workspace Structure

The repository contains one **pnpm workspace** (`pnpm-workspace.yaml`) and one **Cargo workspace**
(`Cargo.toml`):

### Rust Services & Shared Crates

- **`apps/api-rs` (`tulipfarm-api`)**: Primary HTTP API (Axum). Implements Better Auth compatible
  sessions/cookies, workspace governance, conversations, tables, plans, tasks, model catalog,
  feature flags, and Temporal dispatch. Supports `TULIPFARM_API_ROLE=all|requests|jobs`.
- **`apps/worker-rs` (`tulipfarm-worker`)**: Unified multi-queue Rust Temporal worker executing
  agent runs, workflows, knowledge ingestion, and background activities.
- **`apps/storage-worker` (`tulipfarm-storage-worker`)**: Isolated Temporal worker for workspace
  schema provisioning and common migrations. Holds privileged DDL credentials only; never holds
  LLM keys, OAuth tokens, or user-file bucket credentials.
- **`apps/gateway` (`tulipfarm-gateway`)**: Thin Axum reverse proxy for public apps, preview
  routes, and live request relay.
- **`crates/tulipfarm-*`**: Shared backend libraries (`config`, `keyring`, `db`, `telemetry`,
  `workspace-storage`, `tables`, `auth`, `access`, `keep`, `object-storage`, `email`). Business
  logic and protocol clients live here rather than inside `apps/*`.

### TypeScript / Node Applications & Packages

- **`apps/web`**: Vite + React SPA using `@tulipfarm/sprout` design-system components, TanStack
  Router/Query, and Flashwright browser tests (`test/*.browser.ts`).
- **`apps/browser-host` & `apps/render-worker`**: Node + Playwright services for browser automation
  and document/chart rendering.
- **`apps/database`**: Control-plane Postgres migrations, `dev:setup`, `self-host:setup`, and
  workspace admin CLIs.
- **`apps/dev-seed`**: Local Better Auth session minter (`pnpm dev:session`) and idempotent seed
  scenarios/generators (`pnpm seed`, `pnpm seed:reset`).
- **`packages/*`**: Shared TypeScript domain packages (`config`, `tables`, `workspace-storage`,
  `access`, `agents`, `conversations`, `workflows`, `knowledge`, `memory-core`, `memory-keep`,
  `memory-postgres`, `integrations`, `secrets`, `observability`, `extensions`, `icons`, etc.).

## Core Domain Model

- **Tables & Rows**: A table defines a validated schema/shape (`packages/tables`,
  `crates/tulipfarm-tables`); a row is one instance. Field rules reject invalid values before save.
- **Agents & Skills**: An agent has bounded authority (instructions, model, allowed tools/actions);
  a skill supplies a reusable procedure, not authority.
- **Scopes**: Workspace, team, project, and access area are distinct authorization scopes.
- **Four Distinct Memory/Context Stores**:
  1. **Knowledge** — shared workspace/project reference documents indexed for citation.
  2. **Personal memory** — per-user standing memory in Keep.
  3. **Project context** — project instructions and attached files.
  4. **Chat history** — conversation turns and compacted recall.
- **Lifecycle States**: Saved, active, completed, and visible are distinct facts and never
  conflated.

## Security & Isolation Boundaries

1. **Per-workspace schema isolation**: Each workspace runs in its own Postgres schema managed by
   `packages/workspace-storage` / `crates/tulipfarm-workspace-storage` with per-workspace runtime
   credentials. `apps/storage-worker` is isolated from untrusted agent/workflow execution.
2. **Envelope encryption & secret decryption boundary**: `tulipfarm-keyring` / `@tulipfarm/keyring`
   encrypts credentials with AES-256-GCM + AAD. The API encrypts secrets on write but never
   decrypts them for outbound delivery; only workers decrypt (`@tulipfarm/secrets/send` is banned
   in `apps/web` via `.oxlintrc.json`).
3. **Three separate authorization checks**: Integration access (OAuth/token availability),
   source-data permission (workspace/team/table/project RBAC), and action approval (human-in-the-loop
   review gates) are evaluated independently.
4. **Authorization lock mode**: Callbacks holding authorization checks must receive their lock mode
   explicitly from callers (`tulipfarm/authorization-lock-mode` lint).
5. **Memory-core boundary**: `packages/memory-core` stays storage-agnostic; SQL and host adapters
   live in `memory-postgres` and `memory-keep` (`tulipfarm/memory-core-boundary` lint).

## Feature Flags & Extension Points

- **Feature flags**: Every product feature flag is declared once in
  `packages/config/src/feature-flags.ts` (description, default, scope: `user | workspace | global`)
  and evaluated via `isFeatureEnabled` (`@tulipfarm/observability` / `tulipfarm-config`) on the
  server and `useFlag` (`apps/web/src/lib/feature-flags.ts`) on the client. Environment variables
  are reserved for secrets and infrastructure configuration.
- **Extensions**: Server and web extension seams live in [packages/extensions/README.md](packages/extensions/README.md)
  and [apps/web/README.md](apps/web/README.md) (`VITE_TULIPFARM_WEB_EXTENSIONS`). Open-source
  defaults work standalone without hosted extensions.

## Release & Migration Safety

- **Behind-workspace compatibility**: Deployments start new API/worker binaries _before_
  `workspace-rollout` applies new common workspace migrations (`packages/workspace-storage/common/`).
  Code touching newly added tables or columns must tolerate workspaces that are one migration
  behind (`behind-workspace` CI job).
- **Compatibility pins**: Adding a common migration requires sequential numbering
  (`tooling/check-migration-numbers.ts`) and bumping `commonCompatibility.maximum` in
  `packages/workspace-storage/src/runtime.ts` (`tooling/check-compatibility-pins.test.ts`).
- **Observability**: Services emit structured logs and OTLP/HTTP metrics & logs via
  `tulipfarm-telemetry` / `@tulipfarm/observability`, using route templates (`MatchedPath`) to
  avoid high-cardinality labels and never logging secrets or customer message content.
