# TulipFarm — Agent & Developer Guide

This root file is a hub: what applies everywhere, local development setup, commands, and a routing
table. Each area's `AGENTS.md` loads automatically when you work in that directory; read it before
editing there. `CLAUDE.md` symlinks `AGENTS.md` — always edit `AGENTS.md`.
`tooling/check-agents-docs.test.ts` caps this root file at 12,000 chars and every root-to-area
chain at 30,000 chars; long-form guides belong in `DEVELOPMENT.md` or package `README.md` files.

## What TulipFarm Is & Core Invariants

TulipFarm lets people describe business operations in chat. Agents build and use business records,
knowledge, skills, and automations within explicit permissions.

**Domain invariants (keep these distinct in code, schemas, and UI):**

- A **table** defines a shape; a **row** is one instance.
- An **agent** has bounded authority; a **skill** supplies a procedure, not authority.
- **Workspace**, **team**, **project**, and **access area** are distinct scopes.
- **Knowledge**, **personal memory**, **project context**, and **chat history** are distinct stores.
- **Integration access**, **source-data permission**, and **action approval** are separate checks.
- **Saved**, **active**, **completed**, and **visible** are different facts.
- **Secrets:** only the worker may decrypt secrets (`@tulipfarm/secrets/send` is forbidden in web/API
  by `.oxlintrc.json`). Never commit secrets in source, tests, or docs.

**Feature flags:** never gate a product feature with an ad-hoc environment variable (`FOO_ENABLED=1`).
Register every flag in `packages/config/src/feature-flags.ts` with description, default, and scope
(`user`, `workspace`, or `global`). Read it with `isFeatureEnabled` (`@tulipfarm/observability`) on
the server and `useFlag` (`apps/web/src/lib/feature-flags.ts`) in the web app. Environment variables
are for secrets and infrastructure configuration only.

**`@tulipfarm/sprout` pinning:** always pin `@tulipfarm/sprout` to an exact npm version (never a
tarball, git URL, or range). npm can take ~5 minutes to list a release — verify
`npm view @tulipfarm/sprout@X.Y.Z version` before bumping. Keep its name-wide
`minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml`.

## Repository Layout

Single pnpm workspace (`apps/*`, `packages/*`) plus a single Cargo workspace (`Cargo.toml`):

```text
apps/
  api-rs/          Rust HTTP API (Axum, Better Auth compatible, port 3001)
  worker-rs/       Rust unified multi-queue Temporal worker
  storage-worker/  Rust isolated DDL/migration Temporal worker (privileged DB creds only)
  gateway/         Rust thin Axum reverse-proxy
  web/             Vite + React SPA (Sprout UI, Flashwright browser tests, port 5173)
  browser-host/    Playwright browser-use host (port 3010)
  render-worker/   Playwright/document render Temporal worker
  database/        Postgres migrations, dev:setup, self-host:setup, workspace CLIs
  dev-seed/        Local session minter (pnpm dev:session) and seed scenarios (pnpm seed)
crates/            Shared Rust workspace crates (tulipfarm-*)
packages/          Shared TypeScript domain packages (@tulipfarm/*)
infra/             Local Postgres init scripts and infrastructure configs
tooling/           Check runner (pnpm check), custom Oxlint plugins, repo gate tests
```

## Local Development, Auth, Subscriptions & Seed Data

`compose.yaml` binds loopback ports (`127.0.0.1`: Postgres `5432`, Temporal `7233`, Temporal UI
`8233`, Keep `7357`, RustFS `9000`), so **only one worktree's dev stack can run at a time**.

### 1. Start infrastructure and write `.env.local`

```sh
pnpm infra:up                # Postgres + pgvector, Temporal, Keep, RustFS
pnpm dev:setup               # migrates DB, creates buckets, writes apps/*/.env.local
pnpm dev                     # runs infra:up + builds deps + dev:setup + Node dev apps (web, browser-host, render-worker)
```

Run Rust services with the `.env.local` written by `pnpm dev:setup` (e.g.
`cargo run --bin tulipfarm-api -- --env-file=apps/api-rs/.env.local`; see
[DEVELOPMENT.md](DEVELOPMENT.md)).

### 2. Model keys & local subscriptions (`~/.tulipfarm/dev.env`)

API and worker require at least one model route (`ANTHROPIC_API_KEY` or `MODEL_CATALOG_FILE`).
Reuse your local Claude or GitHub Copilot plan across fresh DBs/worktrees via `~/.tulipfarm/dev.env`
(or `TULIPFARM_DEV_ENV_FILE`, never committed):

```sh
TULIPFARM_DEV_PLAN_COPILOT_TOKEN_COMMAND=gh auth token
TULIPFARM_DEV_PLAN_CLAUDE_TOKEN=sk-ant-oat01-...
```

Source `~/.tulipfarm/dev.env` before starting local dev. See [DEVELOPMENT.md](DEVELOPMENT.md) for
optional Huntsman/SearXNG containers.

### 3. Local authentication (always use `localhost`, not `127.0.0.1`)

- Locally, the web app auto-signs in as `dev@tulipfarm.test` (set `DEV_AUTO_SIGN_IN=false` in
  `apps/api-rs/.env.local` to test login).
- Mint a Better Auth session, cookie header, and one-click URL:

```sh
pnpm dev:session --email dev@tulipfarm.test --redirect /seed-basic [--json]
```

- Or open `http://localhost:3001/v1/dev/session?email=dev@tulipfarm.test&redirect=/`. **Always use
  `localhost` (never `127.0.0.1`)** so cookies match `http://localhost:5173`.

### 4. Email templates & seed data

```sh
pnpm dev:email                                       # React Email dev server (http://localhost:3005)
pnpm --filter @tulipfarm/email generate              # compile React Email templates into crates/tulipfarm-email/templates/
pnpm seed --list                                     # list scenarios and generators
pnpm seed basic | rich | empty | agent-builder       # seed a workspace scenario
pnpm seed add <generator> --workspace <slug>         # add member, team, table, rows, ...
pnpm seed manifest [--json]                          # show workspaces and sign-in URLs
pnpm seed:reset --workspace <slug> | --all [--users] # remove seeded data
```

## Commands & Verification

Use focused checks while iterating; run the full gate matching your surface before pushing:

```sh
pnpm check                  # changed-only build/typecheck/test/lint since origin/main
pnpm check:full             # full repo build, typecheck, test, lint, compose check
pnpm lint                   # oxfmt --check + oxlint --deny-warnings + tooling/*.test.ts + doc-links + migrations + table-schemas
pnpm format                 # format with oxfmt (not prettier)
pnpm typecheck              # TypeScript check across all workspaces
pnpm test                   # all workspace tests
pnpm test:apps              # CI group: browser-host, database, dev-seed, web
pnpm test:integrations      # CI group: integrations, memory-*, knowledge, workspace-storage, ...
pnpm test:platform          # CI group: access, agents, conversations, tables, workflows, ...
pnpm test:files <path>      # run specific node:test file(s)
```

**DB integration tests:** build upstream packages first
(`pnpm exec turbo run build --filter=@tulipfarm/<pkg>^...`), then run with
`TEST_ADMIN_DATABASE_URL=postgres://postgres:local-postgres@127.0.0.1:5432/postgres`. Agent/chat
integration tests also need a placeholder model key (e.g. `ANTHROPIC_API_KEY=test-placeholder`) so
the shipped model catalog loads.

**Rust checks (required when touching `Cargo.*`, `crates/`, or `apps/*-rs|gateway|storage-worker`):**

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

For docs-only changes, run `pnpm lint` (which checks formatting and doc links); do not start apps.

## Conventions

- **TypeScript & pnpm:** Node 26 (`.node-version`), pnpm 11.5.3, ESM (`"type": "module"`). Prefer
  `.ts` over `.js`/`.mjs`. Commit dependency changes with `pnpm-lock.yaml`.
- **Lint & style:** Oxfmt (`pnpm format`) and Oxlint (`--deny-warnings`). Custom repo rules in
  `tooling/` enforce design-system usage, `memory-core` boundaries, authorization lock mode,
  product copy, migration numbering, compatibility pins, and CI test-group membership.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
- **Comments:** banned by lint (`tulipfarm/no-comments` for TS/JS; `tooling/check-rust-comments.ts`
  for Rust, including `///` and `//!` doc comments). Record non-obvious architectural decisions in
  `docs/adr/`; only compiler/linter directives are permitted in TS/JS.
- **Public repository:** keep internal tickets, private repo links, and customer details out of
  commits, PRs, comments, and tests.

## Routing Table

| Area                                                                                  | Read                                                                         | Covers                                                                                                |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `apps/web/`                                                                           | [apps/web/AGENTS.md](apps/web/AGENTS.md)                                     | React/Vite SPA, Sprout design-system lint rules, `useFlag`, extensions, Flashwright browser tests     |
| `crates/`, `apps/api-rs/`, `apps/worker-rs/`, `apps/storage-worker/`, `apps/gateway/` | [crates/AGENTS.md](crates/AGENTS.md)                                         | Rust workspace layout, standard stack, zero-panic/unsafe rules, wire & crypto parity, CI/Docker speed |
| `packages/workspace-storage/`                                                         | [packages/workspace-storage/AGENTS.md](packages/workspace-storage/AGENTS.md) | Isolated workspace migrations, `commonCompatibility.maximum`, pin checks, behind-workspace CI         |
| System architecture                                                                   | [ARCHITECTURE.md](ARCHITECTURE.md)                                           | Service topology, Rust + TS boundaries, security/isolation, memory stores, rollout safety             |
| Local setup & services                                                                | [DEVELOPMENT.md](DEVELOPMENT.md)                                             | Prerequisites, Compose services, Huntsman/SearXNG, Temporal Cloud, CI overview                        |
| Web design tokens                                                                     | [apps/web/DESIGN.md](apps/web/DESIGN.md)                                     | Colors, typography, radii, light/dark tokens                                                          |
| Web build & extensions                                                                | [apps/web/README.md](apps/web/README.md)                                     | `VITE_*` build vars, `useFlag`, `VITE_TULIPFARM_WEB_EXTENSIONS`                                       |
| Model catalog & config                                                                | [packages/config/README.md](packages/config/README.md)                       | Model catalog, feature flags, secret files                                                            |
| Email templates                                                                       | [packages/email/README.md](packages/email/README.md)                         | React Email authoring, `pnpm dev:email`, and codegen into `crates/tulipfarm-email`                    |
| Extension points                                                                      | [packages/extensions/README.md](packages/extensions/README.md)               | Server and web extension contracts                                                                    |
