# `apps/api/` — HTTP API Composition

Applies on top of the root [AGENTS.md](../../AGENTS.md).

## Code Map (`src/` is flat)

- `src/server.ts` — loads extensions, starts private Fastify and launches the public Rust API unless externally supervised. Jobs run Fastify directly.
- `src/app.ts` — HTTP application composition and route registration.
- `src/auth.ts`, `src/viewer.ts`, `src/access-token-routes.ts` — authentication, session cookies, local `/v1/dev/session` sign-in, and access tokens.
- `src/workspaces.ts`, `src/workspace-members.ts` — workspace lifecycle and membership routes.
- `src/conversations.ts`, `src/workspace-mcp*.ts`, and domain route modules for agents, tables, files, integrations, and plans.

## Invariants

- **No secret decryption in the API:** Oxlint forbids importing `@tulipfarm/secrets/send` in `apps/api`. Operations that decrypt and send secrets belong in `apps/worker`. The Rust API (`apps/api-rs`) has one exception: it decrypts GitHub tokens for read-only access checks on chat history.
- **Workspace scoping & authorization:** every workspace endpoint must resolve the viewer and enforce authorization through `@tulipfarm/access` before touching workspace data.
- **Local dev sign-in:** `GET /v1/dev/session?email=...&redirect=/path` sets cookies for `http://localhost:5173`; always use `localhost:3001` (not `127.0.0.1:3001`) so cookies match the web origin. Dev sign-in is disabled in production and off loopback.
- **Extension isolation:** register/consume optional hosted behavior only through `@tulipfarm/extensions` slots so OSS runs with `TULIPFARM_EXTENSIONS=` unset.
- **Non-mutating reads:** GET routes, including recursive task/source checks, must not take task mutation advisory locks or conflicting row write locks. Test concurrent reads while task/account writers hold locks, and keep remote source checks outside database transactions.
- **Runtime grants:** verify database-backed routes using the restricted workspace runtime login. New tables and runtime-written columns require explicit GRANT coverage; admin fixtures must not mask missing privileges.

## Verification

```sh
pnpm --filter @tulipfarm/api test                 # unit + expected-session tests
pnpm --filter @tulipfarm/api test:integration     # DB-backed integration tests
pnpm test:files apps/api/test/<file>.ts           # single test file
```

Before running DB integration tests after editing shared packages, build dependencies first: `pnpm exec turbo run build --filter=@tulipfarm/api^...` and pass `TEST_ADMIN_DATABASE_URL` (local Compose Postgres on `127.0.0.1:5432`).
