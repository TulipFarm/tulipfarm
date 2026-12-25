# @tulipfarm/web

The TulipFarm browser app: a Vite + React single-page app. UI components come from
[`@tulipfarm/sprout`](https://github.com/TulipFarm/sprout) (imported per component, e.g.
`@tulipfarm/sprout/button`); components sprout does not have live in `src/components/`.

```sh
pnpm --filter @tulipfarm/web dev        # http://localhost:5173, API at http://localhost:3001
pnpm --filter @tulipfarm/web build      # dist/, plus dist/version.json
pnpm --filter @tulipfarm/web typecheck
pnpm --filter @tulipfarm/web test       # unit tests; *.browser.ts files run individually
```

## Audit History

Workspace settings → Audit History (`/$workspaceSlug/settings/audit`) shows events to admins and direct auditors. Apply filters before downloading JSONL. The download follows the export cursor across all matching pages. The Manage tab is admin-only. Signing credentials are write-only: the browser submits them once, then uses workspace secret IDs to configure delivery.

Workspace settings → Workspace export lets admins queue a portable ZIP and check progress. Tables require a separate read grant or a shared system-table policy. Files and saved definitions follow their normal read permissions. Retained audit history is optional and off by default. Events due to expire within 25 hours of the request are left out, so a ZIP never holds an expired event. Only the requesting member can download a ZIP, for 24 hours after completion. A download that detects changed content or access discards the ZIP permanently. Create a new export even if access is restored. Temporary download errors can be retried. The manifest lists checksums, formats, dependencies and exclusions. Reconnect private integrations separately.

Exports require the private files bucket. The browser checks access before starting a native attachment download. The API checks again on GET and streams verified parts, never a public storage URL. Downloads interrupted after transfer starts appear in the browser’s download manager. The jobs process removes expired, invalidated and abandoned parts on subsequent sweeps. ZIP32 limits apply: fewer than 4 GiB per entry and archive, up to 65,533 payload entries, and an 8 MiB manifest entry budget.

Run `SETTINGS_SCENARIO='audit history' pnpm --filter @tulipfarm/web test:settings` after preparing the browser build with `TULIPFARM_BROWSER_TEST_BUILD=1 VITE_API_URL= pnpm --filter @tulipfarm/web build`.

## Build settings

All are read when the app is built (`import.meta.env`), not at runtime.

| Variable                        | Default                                                             | Purpose                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_API_URL`                  | `http://localhost:3001` in dev, the page's own origin in production | Public API origin. Set it when the API is not served under `/v1` on the app's origin.                                                                                                   |
| `VITE_SUPPORT_EMAIL`            | unset                                                               | Support address on the Help page and the credits banner. Unset hides the contact section. Self-host: `TULIPFARM_SUPPORT_EMAIL`.                                                         |
| `VITE_WEBSITE_URL`              | unset                                                               | Public website origin. When set, the analytics consent banner links to `<origin>/privacy/`, and the consent cookie is shared with the website when the app is on one of its subdomains. |
| `VITE_DOCS_URL`                 | unset                                                               | Public documentation URL for the model setup guide link (default `https://tulipfarm.ai/docs/`) and for scrubbing documentation URLs from analytics properties.                          |
| `VITE_TULIPFARM_WEB_EXTENSIONS` | unset (none)                                                        | Comma-separated web extensions to bundle; see below.                                                                                                                                    |
| `TULIPFARM_RELEASE_BUILD`       | unset                                                               | `1` makes `build` read the release identity from `version.json` and fail without one.                                                                                                   |

## Feature flags

`useFlag(flag)` (`src/lib/feature-flags.ts`) reads `GET /v1/feature-flags?workspace=<slug>`, which
the API evaluates for the signed-in user with `featureFlagSnapshot` from `@tulipfarm/observability`
(the flag provider extension, then `FEATURE_FLAG_*` and `FEATURE_FLAGS_OFF`, then the default).
It reads once per page load for each workspace, never on focus or session changes, so a flag
changed in the provider shows after the next reload. The stored model catalog is also re-read once
per page load, so models behind a flag appear on that reload too. Until the API answers, or if it fails, a flag uses its declared default for the build: on in
development builds, off in production builds.

## Web extensions

`src/extensions.ts` declares every entry an extension may replace, with the open-source default:

| Entry       | Default                                                       | Replaced by                                                                                                                              |
| ----------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `analytics` | `noopBrowserAnalytics`: no consent banner, script, or request | A `BrowserAnalytics` client (product analytics, error reports). The app calls it through `guardBrowserAnalytics`.                        |
| `credits`   | Renders nothing; self-hosted workspaces are unmetered         | A sidebar credit balance component (`{ workspaceId, slug }`). Use `creditsAreUnlimited` to hide it when `available`/`granted` is `null`. |

Extensions are chosen at build time. `VITE_TULIPFARM_WEB_EXTENSIONS` lists module specifiers
(package names resolvable from `apps/web`, or paths relative to `apps/web`), each default-exporting
an extension. Vite compiles them into `virtual:tulipfarm-web-extensions`; the registry applies them
in order before the first render, then seals. Two extensions cannot override the same entry.

```ts
// my-web-extension/src/index.tsx
import { defineWebExtension } from '@tulipfarm/extensions/web';

export default defineWebExtension({
  name: 'my-analytics',
  register(registrar) {
    registrar.override('analytics', createMyBrowserAnalytics());
  },
});
```

```sh
VITE_TULIPFARM_WEB_EXTENSIONS=@acme/tulipfarm-web-extension pnpm --filter @tulipfarm/web build
```

An analytics client must keep consent: report `configured()` as true only when installed, send
nothing until `choose(true)`, and honour Do Not Track / Global Privacy Control. The vendor-neutral
consent cookie and URL scrubbing helpers are in `src/lib/browser-analytics.ts`.

When the route error page ("Could not open TulipFarm") renders, the app calls
`capture('route_error_shown', { kind, status?, errorType })` (`src/lib/route-error-report.ts`). The
properties never include the error message, URL or stack. React errors also reach `captureException`.

When a chat message ends up not sent, the app calls
`capture('chat_send_failed', { reason, status?, code? })` (`src/features/chat/send-failure-report.ts`).
`reason` is `rejected`, `unsent`, `offline`, `updating` or `uncertain`; `status` is the API's error
status and `code` its short error code. The properties never include the message, chat or error text.

## Self-hosting

`apps/web/Dockerfile` builds the app and serves it with Caddy using `self-host/Caddyfile`, which
also proxies `/v1` to the API on the same origin. See `self-host/compose.yaml` (`web` service).
