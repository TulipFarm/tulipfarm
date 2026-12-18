# Model continuity and plan metadata derive from the active catalog

Runtime code used to carry a frozen model snapshot
(`packages/config/src/legacy-models-2026-10-19.json`), short legacy plan-family
aliases (`chatgpt-sol`, `claude-plan-sonnet`, and similar), prefix-based vendor
regexes, and hardcoded fallback model lists. Self-hosted and custom deployments
that supplied their own model catalog still depended on those built-in model
IDs and names.

We decided to remove the frozen snapshot and all hardcoded model lists from
runtime code. Served bundle model IDs, pricing revisions, usage canonicalization,
rate-limited plan fallbacks, Claude plan probes, preloader model matching,
evals defaults, and browser UI labels now resolve exclusively from the active
deployment catalog and workspace settings.

## Considered Options

- **Keep `legacy-models-2026-10-19.json` and legacy short plan aliases.**
  Rejected: keeps retired vendor model IDs baked into source code and prevents
  deployments from owning their full model catalog.
- **Load a separate legacy snapshot file via environment variable.** Rejected:
  adds configuration surface for compatibility state that new deployments do
  not need.

## Consequences

- `parseModelResolution` without a trusted bundle validates the resolution
  shape rather than checking against a built-in frozen snapshot.
- Bundle model IDs and pricing revisions (`prices-<hash>`) are derived from the
  active catalog rather than the fixed `prices-2026-10-19.1` revision.
- Legacy short plan family IDs are no longer mapped to hardcoded vendor slugs;
  callers and saved preferences use versioned plan family IDs from the active
  catalog or connected subscription.
