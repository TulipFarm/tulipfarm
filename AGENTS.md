# TulipFarm — Agent Guide

This root file is a hub: standing invariants, workspace layout, commands, and a routing table. Each subtree's `AGENTS.md` loads automatically when you work in that directory; read it before editing there. `CLAUDE.md` symlinks `AGENTS.md` — always edit `AGENTS.md`. Long-form local setup lives in [DEVELOPMENT.md](DEVELOPMENT.md); architectural decisions live in `docs/adr/`.

TulipFarm lets people describe business operations in chat. Agents build and run business records, knowledge, skills, and automations within explicit, server-enforced permissions.

## Architectural Invariants

- **Server-enforced boundaries, never prompt-only:** integration access, source-data permission, and action approval are separate server-side checks. Drafts and review cards are not human approval; a denied tool call must never be routed around.
- **Strict runtime isolation:** `apps/api` composes HTTP and auth; `apps/worker` runs Temporal workflows and activities. Oxlint forbids `apps/api` from importing `@tulipfarm/secrets/send` — only `apps/worker` may decrypt secrets. One exception: `apps/api-rs` decrypts GitHub tokens, only to check that a reader still has access to the GitHub sources in chat history.
- **No-op extension seams:** optional hosted capabilities plug in via `@tulipfarm/extensions` (`TULIPFARM_EXTENSIONS`) and `apps/web/src/extensions.ts` (`VITE_TULIPFARM_WEB_EXTENSIONS`). Core OSS must build and run with no extensions configured.
- **Distinct domain concepts:** a table defines a schema, a row is one instance; an agent has bounded authority, a skill supplies a procedure (not authority); workspace, team, project, and access area are distinct; knowledge, personal memory, project context, and chat history are distinct stores; saved, active, completed, and visible are different facts.
- **TypeScript only, zero comments:** write all new code, scripts, and tests in `.ts`/`.tsx` (`tooling/check-no-new-js.ts` rejects new `.js`/`.mjs`, except `apps/web/public/sw.js`). Non-directive comments are banned by `tulipfarm/no-comments`; keep only compiler/linter directives and shebangs, and record non-obvious architectural decisions in `docs/adr/`.
- **Pinned Sprout UI:** pin `@tulipfarm/sprout` to an exact npm version (never a tarball or git URL), check `npm view @tulipfarm/sprout@X.Y.Z version` before bumping, and keep its name-wide `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml`.
- **Every tested workspace belongs to a CI group:** `tooling/test-groups.test.ts` fails `pnpm lint` if a new workspace is missing from `test:apps`, `test:integrations`, or `test:platform` in `package.json`.
- **Rust/SQL behavioral parity:** table SQL changes require real-Postgres tests against the workspace migrations, covering create, publish, inspect, and row write/read for workspace admins and authorized team members. Keep Rust and TypeScript behavior aligned; mocked queries and name-only checks are not parity tests.
- **Actionable SQL failures:** never classify PostgreSQL programming/schema defects (`42xxx`, including `42P01`, `42703`, and `42883`) as schema-pending on up-to-date workspaces (only the explicit `version < commonCompatibility.maximum` rollout window may report updating) or swallow them as opaque storage faults. Preserve structured SQLSTATE and class-`42` diagnostics in internal logs/telemetry (never raw `22xxx` user-value messages) while keeping user-facing errors safe. `pnpm lint` checks literal `tf_*` relation references against migration-defined tables/views; the migration runner owns the bootstrap `tf_common_migrations` ledger.

## Repository Layout

```
apps/
  api/               HTTP API composition, auth, workspace/route handlers (apps/api/AGENTS.md)
  api-rs/            Rust HTTP listener in front of `apps/api`: serves metadata, health and migrated routes, proxies the rest
  worker/            Temporal workers, workflows, activities, schedules (apps/worker/AGENTS.md)
  web/               Vite + React + Sprout SPA (apps/web/AGENTS.md)
  cli/               `tulipfarm` self-host launcher in Rust: start, stop, status, logs, upgrade, promote, doctor and reset
  database/          Database CLI (`pnpm db`), dev/self-host setup, platform migrations
  database-rs/       Rust database CLI (`status --env local` only)
  dev-seed/          Local dev seed (`pnpm seed`) and session CLI (`pnpm dev:session`)
  gateway-rs/        Rust gateway for draft, live and public apps
  browser-host/      Browser session host (Playwright/Chromium)
  render-worker/     Document/media render worker (Playwright/Chromium)
  storage-worker-rs/ Rust Temporal worker for workspace storage: provisioning, migrations and cleanup sweeps

packages/
  # Core platform
  access/            Workspace/team/project authorization & access areas (packages/access/AGENTS.md)
  agents/            Agent chat loop, tools, approvals, skills, subagents (packages/agents/AGENTS.md)
  apps/              Workspace app definitions & lifecycle
  config/            Model catalog (`catalog/models.json`) & env config
  conversations/     Conversation runtime & tool-error boundaries (packages/conversations/AGENTS.md)
  execution/         Code/sandbox execution state, jobs & output
  execution-contract/ Shared execution protocol types
  extensions/        Runtime & web extension slot contracts (packages/extensions/README.md)
  observability/     Tracing, error codes, feature-flag snapshot evaluation
  workspaces/        Workspace domain model & settings
  workspace-storage/ Per-workspace Postgres runtime & common SQL migrations (packages/workspace-storage/AGENTS.md)

  # Memory, knowledge & planning
  knowledge/         Workspace knowledge storage & retrieval
  memory-core/       Memory domain contracts (enforced by tooling/memory-core-lint.ts)
  memory-keep/       Keep HTTP client adapter
  memory-postgres/   Postgres memory adapter
  plan-documents/    Plan document & graph utilities

  # Data & workflows
  tables/            Structured business tables & schema generator (`pnpm tables:schemas`)
  workflows/         Workflow definitions & execution contracts
  workflow-snippets/ Reusable workflow code snippets
  recommendations/   Proactive recommendation contracts, rules & context
  content-budget/    Token/size budgeting utilities

  # Integrations & MCP
  integrations/      Shared integration registry & contracts
  api-calls/         Outbound HTTP API call contracts & policy
  atlassian/         Jira/Confluence integration
  browser/           Browser automation contracts & client
  email/             Email sender (ACS/SMTP)
  files/             Workspace file storage & readable SQL contracts
  github/            GitHub integration
  google-workspace/  Google Workspace (Gmail/Calendar/Drive) integration
  mcp-catalog/       Official MCP server catalog metadata
  media/             Media processing utilities
  messages/          Message decisions, prepared replies & Needs attention items for any app
  provider-mcp/      External/custom MCP session & contracts
  slack/             Slack integration & delivery
  slack-presentation/ Slack Block Kit formatting & validation
  social/            Social platform contracts & digest variants
  workspace-mcp/     Hosted workspace MCP contracts & validation
  workspace-mcp-transport/ Workspace MCP HTTPS/OAuth transport & policy

  # Shared tooling & evaluation
  build-info/        Build/release metadata
  evals/             Agent evaluation suites & baselines
  icons/             Shared icon assets
  keyring/           Key rotation & keyring utilities
  secrets/           Secret encryption/cipher contracts (`@tulipfarm/secrets/send` is worker-only)
  typescript-config/ Shared tsconfig presets

crates/
  tulipfarm-access/            Agent grants, membership, review policy and source checks
  tulipfarm-admission/         Session, origin and rate-limit checks for HTTP requests
  tulipfarm-apps/              App hosts, names, request handles and store
  tulipfarm-config/            Build info, secret files and environment parsing
  tulipfarm-db/                Postgres pools, workspace schemas, roles and transactions
  tulipfarm-error/             Shared error classes, SQLSTATE mapping and tool errors
  tulipfarm-github-verifier/   GitHub source checks for chat history
  tulipfarm-keyring/           Encryption keys and versioned envelopes
  tulipfarm-object-storage/    Object storage client
  tulipfarm-tables/            Table definitions, proposals, execution and cleanup
  tulipfarm-telemetry/         Logs, metrics and trace context
  tulipfarm-workspace-storage/ Workspace provisioning, migrations and lifecycle
  tulipfarm-workspaces/        Workspace store and chat history reads

tooling/             Repo check runner (`check.ts`), custom Oxlint plugins, doc-link & migration guards
infra/               Local Compose Postgres/Keep init scripts
self-host/           Self-hosted Compose & Caddyfile
docs/adr/            Architecture Decision Records
```

## Commands

Prerequisites: Node 26 (`.node-version`), pnpm `11.5.3`, Docker. Commit `pnpm-lock.yaml` with dependency changes.

```sh
pnpm install --frozen-lockfile
pnpm dev                        # starts Compose infra (Postgres :5432, Temporal :7233, RustFS :9000, Keep :7357) + all apps
pnpm infra:up | pnpm infra:down # manage local Compose dependencies
pnpm check                      # lint + typecheck + tests for files changed since origin/main (`--base=<ref>`)
pnpm lint                       # oxfmt --check + oxlint (--deny-warnings) + tooling/*.test.ts + no-new-js + doc-links + agent-guides + migration-numbers + sql-relations + tool-error-boundary + table-schemas --check
pnpm format                     # format with Oxfmt (not Prettier)
pnpm typecheck                  # Turborepo typecheck across all workspaces
pnpm test                       # all unit tests (or narrow: `pnpm --filter @tulipfarm/<pkg> test`)
pnpm test:apps | test:integrations | test:platform   # CI test groups
pnpm test:files <path>          # run one or more Node test files directly
pnpm build                      # build all workspaces (build deps before DB tests: `pnpm exec turbo run build --filter=@tulipfarm/<pkg>^...`)
```

- **Local dependencies:** Compose binds fixed loopback ports (`5432`, `7233`, `9000`, `7357`), so only one dev stack runs at a time.
- **DB integration tests:** require `TEST_ADMIN_DATABASE_URL` (defaults to local Compose Postgres `127.0.0.1:5432/postgres`); agent integration tests also require a placeholder provider key (e.g. `ANTHROPIC_API_KEY=test-placeholder`) so the model catalog initializes.
- **Conventional Commits:** use `feat:`, `fix:`, `chore:`, `docs:`, `refactor:` prefixes. Keep secrets in configuration, never in source or docs.

## Keeping Docs Current

- **Docs line:** a pull request that changes product code needs a line in its description that says what people will notice: `Docs: files can be up to 10 MB each, down from 100 MB`. If nobody will notice, write `Docs: none, <reason>`. Cover changed labels, limits, defaults, permissions, prices, errors and self-hosting settings. `tooling/docs-line.ts` checks this in CI, and [tulipfarm.ai/docs](https://tulipfarm.ai/docs/) is updated from these lines after each release.
- **Evals line:** a pull request that changes prompts, tool descriptions, the model catalog or the agent loop needs a line in its description with the eval scores before and after, or `Evals: none, <reason>`. The evals run on your machine, not in CI. `tooling/evals-line.ts` checks that the saved scores match the code. A case that got worse needs a maintainer's approval. See [packages/evals/README.md](packages/evals/README.md).
- **Guides change with the code:** when a change makes a fact in an `AGENTS.md`, `README.md`, `DEVELOPMENT.md`, `GLOSSARY.md` or `self-host/README.md` wrong, fix it in the same pull request. Add a rule only if it will help the next person; delete rules that no longer apply.
- **Guide check:** `tooling/check-agent-guides.ts` runs in `pnpm lint`. It fails when the layout above misses a workspace, or a guide names a path, link or `pnpm` script that does not exist.

## Routing Table

| Area                          | Read                                                                         | Covers                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `packages/access/`            | [packages/access/AGENTS.md](packages/access/AGENTS.md)                       | Workspace/team/project authorization, source revalidation, workflow read boundaries         |
| `packages/tables/`            | [packages/tables/AGENTS.md](packages/tables/AGENTS.md)                       | Table creation, schema proposals, mutation errors, authorization, reliability tests         |
| `packages/agents/`            | [packages/agents/AGENTS.md](packages/agents/AGENTS.md)                       | Chat loop, tool registration, action-review approvals, subagents, skills, compaction, tests |
| `packages/conversations/`     | [packages/conversations/AGENTS.md](packages/conversations/AGENTS.md)         | Tool-error boundaries, capability discovery, lock-free reads and SQL relation safety        |
| `packages/workspace-storage/` | [packages/workspace-storage/AGENTS.md](packages/workspace-storage/AGENTS.md) | Common SQL migrations, `commonCompatibility` pins, workspace transactions                   |
| `apps/api/`                   | [apps/api/AGENTS.md](apps/api/AGENTS.md)                                     | Fastify server composition, routes, auth & local dev sign-in, secret boundaries             |
| `apps/web/`                   | [apps/web/AGENTS.md](apps/web/AGENTS.md)                                     | Vite/React structure, Sprout design-system lint rules, extensions, browser tests            |
| `apps/worker/`                | [apps/worker/AGENTS.md](apps/worker/AGENTS.md)                               | Temporal workers, workflows/activities, bundling, composition modules                       |
| Local setup & CI              | [DEVELOPMENT.md](DEVELOPMENT.md)                                             | Local services, provider keys, plan tokens, CI workflow layout                              |
| Extensions                    | [packages/extensions/README.md](packages/extensions/README.md)               | Runtime extension slot contracts                                                            |
