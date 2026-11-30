# `apps/web` — Frontend Agent Guide

Vite + React SPA for TulipFarm. See [README.md](README.md) for `VITE_*` build settings and web
extensions, [DESIGN.md](DESIGN.md) for color/type tokens, and
[src/lib/query/README.md](src/lib/query/README.md) for TanStack Query conventions.

## Design System & Oxlint Rules

Oxlint (`.oxlintrc.json`, `@shadcn/lint`, and `tooling/design-system-lint.ts`) enforces strict UI
hygiene across `apps/web/**/*.tsx`:

- **Use `@tulipfarm/sprout/<name>` controls** and semantic variants. Never restyle Sprout
  components with `className` overrides (`shadcn/no-restyle`, `tulipfarm/no-component-overrides`);
  put layout (spacing, flex, grid) on surrounding HTML elements instead.
- **No native `<button>` or hand-rolled dropdowns:** use Sprout `Button` and shared `Select`
  (`tulipfarm/shared-controls`, `tulipfarm/custom-select`). Low-level custom controls belong only
  in the allowlisted files in `.oxlintrc.json` (`apps/web/src/components/{...}.tsx`).
- **No inline styles, raw colors, or arbitrary Tailwind values:** use semantic tokens from
  [DESIGN.md](DESIGN.md) (`shadcn/no-inline-styles`, `shadcn/no-raw-colors`,
  `shadcn/no-arbitrary-values`, `shadcn/require-static-classes`).
- **Icons:** import icons only from `@tulipfarm/icons` (never `lucide-react`, `reicon-react`,
  `@radix-ui/react-icons`, or `@hugeicons/*`).
- **Secrets:** never import `@tulipfarm/secrets/send` in `apps/web`.
- **UI states:** define loading, empty, success, and error states for every UI change.

## Feature Flags & Extensions

- Read flags with `useFlag(flag)` from `src/lib/feature-flags.ts` (registered in
  `packages/config/src/feature-flags.ts`). Flags are fetched once per page load per workspace.
- Extension points live in `src/extensions.ts` (`analytics`, `credits`) and are bundled at build
  time via `VITE_TULIPFARM_WEB_EXTENSIONS`.

## Commands & Browser Tests

```sh
pnpm --filter @tulipfarm/web dev              # http://localhost:5173 (API at http://localhost:3001)
pnpm --filter @tulipfarm/web typecheck
pnpm --filter @tulipfarm/web test             # unit tests (test/*.test.ts)
pnpm --filter @tulipfarm/web build            # production bundle + dist/version.json
```

`apps/web` aliases `playwright` to Flashwright (`npm:flashwright`), separate from `browser-host`'s
`playwright-core`. Browser tests (`test/*.browser.ts`) require a built `tulipfarm-api` binary
(`cargo build --bin tulipfarm-api`, passed via `TULIPFARM_API_BIN`), built web bundles, and
`TEST_ADMIN_DATABASE_URL`:

```sh
pnpm --filter @tulipfarm/web test:browser --shard=1/10 --jobs=4
# Or a targeted browser suite from package.json, e.g.:
pnpm --filter @tulipfarm/web test:settings
```
