# `apps/web/` — React SPA

Applies on top of the root [AGENTS.md](../../AGENTS.md). Build settings, feature flags, and web extensions are documented in [README.md](README.md).

## Code Map

- `src/pages/` — top-level route pages.
- `src/features/` — product areas (`access/`, `agents/`, `apps/`, `chat/`, `integrations/`, `tables/`, `workflows/`, etc.).
- `src/components/` — shared UI components that `@tulipfarm/sprout` does not provide.
- `src/lib/` — client utilities (`feature-flags.ts`, `browser-analytics.ts`, `route-error-report.ts`).
- `src/extensions.ts` — build-time web extension slots (`analytics`, `credits`), loaded via `VITE_TULIPFARM_WEB_EXTENSIONS`.

## Invariants & Design-System Lint

Root `.oxlintrc.json` loads `tooling/design-system-lint.ts` and enforces:

- **Use `@tulipfarm/sprout/<name>` controls:** native interactive elements like `<button>` are rejected outside allowlisted wrapper files in `.oxlintrc.json`.
- **Never use native `<select>`:** native `<select>`, `<option>`, and `<optgroup>` elements (and `NativeSelect` wrappers) are forbidden across the web app (`tulipfarm/shared-controls` and `tulipfarm/custom-select`, with no file exemptions). Always use `@tulipfarm/sprout/select` (`Select`, `SelectTrigger`, `SelectValue`, `SelectContent`, `SelectItem`) for short, fixed lists or `@tulipfarm/sprout/combobox` for searchable/growing lists.
- **No restyling imported components:** `className`, `style`, and opaque spreads on imported Sprout/UI components are banned (`shadcn/no-restyle`, `no-inline-styles`, `no-raw-colors`, `no-arbitrary-values`, `require-static-classes`). Put layout on surrounding HTML instead.
- **Icons in dropdown menus:** prefer leading `@tulipfarm/icons` icons (`size="sm"`, `aria-hidden="true"`) on `DropdownMenuItem` actions unless an edge case makes icons unhelpful, using the canonical action-to-icon mapping in [DESIGN.md](DESIGN.md) so the same action always uses the same icon app-wide.
- **Complete UI states:** define loading, empty, success, and error states for every view change.
- **Feature flags:** read via `useFlag(flag)` (`src/lib/feature-flags.ts`); flags fetch once per page load per workspace.
- **Consent & telemetry hygiene:** `route_error_shown` and `chat_send_failed` analytics payloads must never include error messages, URLs, stacks, or chat text.

## Verification

```sh
pnpm --filter @tulipfarm/web dev            # http://localhost:5173 (API at http://localhost:3001)
pnpm --filter @tulipfarm/web typecheck
pnpm --filter @tulipfarm/web test           # unit tests
pnpm --filter @tulipfarm/web test:browser   # browser suite (apps/web aliases playwright to Flashwright)
pnpm --filter @tulipfarm/web build          # dist/ + dist/version.json
```

Local sign-in uses `http://localhost:3001/v1/dev/session?email=dev@tulipfarm.test&redirect=/` (`localhost`, not `127.0.0.1`, so session cookies match `:5173`).
