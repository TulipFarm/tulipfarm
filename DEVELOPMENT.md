# Development

## Prerequisites

- **Node.js:** version in [`.node-version`](.node-version) (26).
- **pnpm:** `11.5.3` (`npm install --global pnpm@11.5.3`).
- **Rust:** toolchain pinned in [`rust-toolchain.toml`](rust-toolchain.toml) (`1.100.1`, with
  `rustfmt` and `clippy`).
- **Protobuf compiler (`protoc`):** required to build the Rust Temporal SDK (`brew install protobuf`
  on macOS; `apt-get install protobuf-compiler libprotobuf-dev` on Debian/Ubuntu).
- **Docker with Docker Compose:** for local Postgres, Temporal, Keep, and RustFS.

## Set up

```sh
pnpm install --frozen-lockfile
pnpm lint
```

## Local dependencies

[`compose.yaml`](compose.yaml) runs the development services, bound to `127.0.0.1` with local-only
credentials (because ports are fixed on loopback, **only one worktree's dev stack can run at a
time**):

| Service                        | Port |
| ------------------------------ | ---- |
| PostgreSQL with pgvector       | 5432 |
| Temporal                       | 7233 |
| Temporal UI                    | 8233 |
| Keep (memory and Knowledge)    | 7357 |
| RustFS (S3-compatible storage) | 9000 |

[`infra/postgres/init.sql`](infra/postgres/init.sql) creates the `tulipfarm` and `temporal`
databases on first start. [`infra/postgres/keep.sql`](infra/postgres/keep.sql) creates the `keep`
login and database on every start, so an existing data volume gets them too.

[Keep](https://github.com/TulipFarm/keep) holds personal memory, answers Knowledge search and
recalls compacted chats. `pnpm dev:setup` points the API and worker at it with `KEEP_ENDPOINT` and
`KEEP_TOKEN`. Without `KEEP_ENDPOINT`, personal memory reports that it can't be reached, chats
aren't learned from, and Knowledge search uses the local search index.

```sh
pnpm infra:up     # start and wait for health checks
pnpm dev:setup    # run DB migrations, create buckets, write apps/*/.env.local
pnpm infra:down   # stop containers
```

### Running the local stack

1. **Start infrastructure and Node apps** (`web` on `http://localhost:5173`, `browser-host` on
   `3010`, `render-worker`):

   ```sh
   pnpm dev
   ```

2. **Start Rust services** in separate terminals (each reads the `.env.local` written by
   `pnpm dev:setup`, while preserving any variables already exported in your shell):

   ```sh
   # Source ~/.tulipfarm/dev.env (or export a model key like ANTHROPIC_API_KEY) first
   set -a && [ -f ~/.tulipfarm/dev.env ] && source ~/.tulipfarm/dev.env && set +a

   cargo run --bin tulipfarm-api -- --env-file=apps/api-rs/.env.local
   set -a && source apps/worker-rs/.env.local && set +a && cargo run --bin tulipfarm-worker
   set -a && source apps/storage-worker/.env.local && set +a && cargo run --bin tulipfarm-storage-worker
   ```

Agent page reads are off unless `HUNTSMAN_ENDPOINT` points at a
[Huntsman](https://github.com/TulipFarm/huntsman) scraper, and web search is off unless
`SEARXNG_ENDPOINT` points at a SearXNG instance with JSON output. Export them before
`pnpm dev:setup` to write them to the API and worker env files. A Huntsman that requires a token
also takes `HUNTSMAN_TOKEN`. To run both locally:

```sh
docker run -d --name huntsman -p 127.0.0.1:8080:8080 ghcr.io/tulipfarm/huntsman:0.5.1
docker run -d --name searxng -p 127.0.0.1:8888:8080 -e SEARXNG_SECRET="$(openssl rand -hex 32)" \
  -v "$PWD/self-host/searxng/settings.yml:/etc/searxng/settings.yml:ro" searxng/searxng:2026.10.27-b5ed73fcb
export HUNTSMAN_ENDPOINT=http://127.0.0.1:8080 SEARXNG_ENDPOINT=http://127.0.0.1:8888
```

Temporal Cloud takes `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_TLS=true`, and
`TEMPORAL_API_KEY` or `TEMPORAL_API_KEY_FILE`; setup copies the resolved values to the service env
files. With these unset, local defaults are unchanged. See
[`self-host/README.md`](self-host/README.md#public-web).

## Model keys & local subscriptions

The API and worker start only when the model catalog serves at least one model, so export a
provider key such as `ANTHROPIC_API_KEY` before starting them. The shipped catalog
([`packages/config/catalog/models.json`](packages/config/catalog/models.json)) skips models whose
key is unset; `MODEL_CATALOG_FILE` or `MODEL_CATALOG` replaces it. See
[`packages/config/README.md`](packages/config/README.md#configuration).

Each member can connect their own ChatGPT plan in Models settings. Local development completes the
sign-in on `http://127.0.0.1:1455/auth/callback`; see
[`self-host/README.md`](self-host/README.md#chatgpt-plan).

To use your own Claude or GitHub Copilot plan locally without signing in on every fresh database
or workspace, put a token (or a command that prints one) in `~/.tulipfarm/dev.env` (or the file
`TULIPFARM_DEV_ENV_FILE` names). Every worktree reads it, and it never enters the repository:

```sh
TULIPFARM_DEV_PLAN_COPILOT_TOKEN_COMMAND=gh auth token
TULIPFARM_DEV_PLAN_CLAUDE_TOKEN=sk-ant-oat01-...
```

The first time a member's model list loads in a workspace, the API connects that member's plan
with the token, as if they had pasted it in Models settings. It only runs where local sign-in
does, and leaves a working connection alone.

## Local authentication

Locally, the web app skips the login page and signs you in as the mock user `dev@tulipfarm.test`
(Dev User). After you log out, that tab stays signed out so you can test sign-in; a new tab signs
in again. To always see the login page, set `DEV_AUTO_SIGN_IN=false` in `apps/api-rs/.env.local`
and restart the API. Auto sign-in never runs in production, with an email transport, or off
loopback.

To mint a real Better Auth session, cookie header, and one-click sign-in URL for any email:

```sh
pnpm dev:session --email dev@tulipfarm.test --redirect /seed-basic [--json]
```

You can also open `http://localhost:3001/v1/dev/session?email=dev@tulipfarm.test&redirect=/`
directly. **Always use `localhost` (not `127.0.0.1`)** so session cookies match the web app at
`http://localhost:5173`.

## Seed data

Use `@tulipfarm/dev-seed` to populate realistic workspaces and users locally:

```sh
pnpm seed --list                                     # list scenarios and generators
pnpm seed basic                                      # owner + member, team, 2 tables, chats, project, skill, agent
pnpm seed rich                                       # varied roles/teams, 4 tables, workflows, knowledge, integrations
pnpm seed empty                                      # ready workspace with no content (empty states)
pnpm seed agent-builder                              # People Ops team, policies, draft/reviewed skills, agent
pnpm seed add <generator> --workspace <slug>         # add member, team, table, rows, ...
pnpm seed manifest [--json]                          # show seeded workspaces and one-click sign-in URLs
pnpm seed:reset --workspace <slug> | --all [--users] # remove seeded workspaces
```

## Email templates

Transactional emails are authored in [`packages/email`](packages/email/README.md) with React Email
and Tailwind, then compiled to static HTML and plain-text templates embedded in
`crates/tulipfarm-email/templates/` so Rust services render them with no Node runtime dependency.

```sh
pnpm dev:email                                # live React Email viewer on http://localhost:3005
pnpm --filter @tulipfarm/email generate       # compile templates into crates/tulipfarm-email/templates/
pnpm --filter @tulipfarm/email check:templates # verify checked-in Rust templates match React Email sources
```

## Commands

| Command                                                 | What it does                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                              | Start Compose dependencies, run `dev:setup`, and start Node dev apps (`web`, `browser-host`, `render-worker`) |
| `pnpm dev:email`                                        | Start the React Email template dev server on `http://localhost:3005`                                          |
| `pnpm dev:setup`                                        | Run migrations, create object-storage buckets, and write `apps/*/.env.local`                                  |
| `pnpm dev:session`                                      | Mint a local Better Auth session and one-click sign-in URL                                                    |
| `pnpm seed`                                             | Seed local workspaces (`--list`, `basic`, `rich`, `empty`, `agent-builder`, `add`, `manifest`)                |
| `pnpm build`                                            | Build all TypeScript workspaces                                                                               |
| `pnpm lint`                                             | Format check (Oxfmt), Oxlint (`--deny-warnings`), `tooling/*.test.ts`, doc links, migrations, table schemas   |
| `pnpm lint:fix`                                         | Apply Oxlint auto-fixes                                                                                       |
| `pnpm format`                                           | Format files with Oxfmt                                                                                       |
| `pnpm format:check`                                     | Check formatting without writing changes                                                                      |
| `pnpm typecheck`                                        | Type-check all TypeScript workspaces                                                                          |
| `pnpm test`                                             | Run unit tests in all TypeScript workspaces                                                                   |
| `pnpm test:<group>`                                     | Run one CI test group: `apps`, `integrations`, or `platform`                                                  |
| `pnpm test:files <...>`                                 | Run specific `node:test` file(s) directly                                                                     |
| `pnpm check`                                            | Check only what changed since `origin/main` (`--base=<ref>` to change)                                        |
| `pnpm check:full`                                       | Build, type-check, test, and lint everything, and validate Compose files                                      |
| `cargo fmt --all -- --check`                            | Check Rust formatting                                                                                         |
| `cargo clippy --workspace --all-targets -- -D warnings` | Lint all Rust crates and binaries                                                                             |
| `cargo test --workspace`                                | Run Rust unit and workspace tests                                                                             |

### DB integration tests

Build upstream packages first, then run with `TEST_ADMIN_DATABASE_URL` (and a placeholder provider
key for agent/conversation tests):

```sh
pnpm exec turbo run build --filter=@tulipfarm/<pkg>^...
TEST_ADMIN_DATABASE_URL=postgres://postgres:local-postgres@127.0.0.1:5432/postgres \
  ANTHROPIC_API_KEY=test-placeholder \
  pnpm --filter @tulipfarm/<pkg> exec node --test --test-concurrency=1 test/<file>.integration.mjs
```

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request and push to
`main` with path-aware filtering:

- **TypeScript matrix:** `lint`, `typecheck`, and the three test groups (`test:apps`,
  `test:integrations`, `test:platform`). Every tested workspace belongs to exactly one group
  (`tooling/test-groups.test.ts` enforces this in `lint`).
- **Rust (`rust` & `build-api-rs`):** `cargo fmt --check`, `cargo clippy -- -D warnings`,
  `cargo test --workspace`, and building the `tulipfarm-api` binary for browser tests.
- **Browser (`web-browser`):** 10 parallel shards running `apps/web/test/*.browser.ts` against the
  built `tulipfarm-api` binary and Postgres.
- **Behind-workspace (`behind-workspace`):** runs workspace and app integration tests against a
  workspace one common migration behind to catch unsafe rollouts (`42P01`).

[`.github/workflows/sprout-upgrade.yml`](.github/workflows/sprout-upgrade.yml) upgrades
`@tulipfarm/sprout` when Sprout publishes a release, following
[`.github/sprout-upgrade/PROMPT.md`](.github/sprout-upgrade/PROMPT.md) and
[`.github/sprout-upgrade/ADOPT.md`](.github/sprout-upgrade/ADOPT.md).

## Layout

- `apps/`: deployable Rust (`api-rs`, `worker-rs`, `storage-worker`, `gateway`) and TypeScript
  (`web`, `browser-host`, `render-worker`, `database`, `dev-seed`) applications.
- `crates/`: shared Rust workspace crates (`tulipfarm-*`).
- `packages/`: shared TypeScript domain packages (`@tulipfarm/*`).
- `infra/`: local infrastructure configuration.
- `tooling/`: repository check runner, lint rules, and local verification scripts.

See [ARCHITECTURE.md](ARCHITECTURE.md) for system topology and isolation boundaries.
