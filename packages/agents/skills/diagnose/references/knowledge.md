# Diagnosing Knowledge & Syncs

## Inspection Sequence

1. Call `knowledge.sources` (optionally filtered by `provider`) to inspect external provider sync states (`queued`, `syncing`, `ready`, `failed`), source `state` (`active`, `paused`, `disconnected`), `failure`, and `nextAttemptAt`.
2. Call `knowledge.list` to inspect the user's own uploaded Knowledge notes and files and their parsing states.
3. Call `knowledge.retrieve` with the user's failing query to verify whether indexed passages exist and check `indexedAt` / `sourceSyncedAt` freshness.
4. When a source is `disconnected` or `failed` with auth errors, cross-check `integrations.list`.

## Common Root Causes & Remediations

- **Disconnected or failed provider sync**: `state: "disconnected"` or `syncState: "failed"` in `knowledge.sources`. Cross-check `integrations.list`; if auth expired, prepare `integrations.connect` for the affected provider.
- **Paused source or queued initial sync**: `state: "paused"` or `syncState: "queued"` / `"syncing"`. Report the exact state and `nextAttemptAt` so the user knows whether to resume the source or wait.
- **Document parsing failure**: Check `knowledge.list` parsing state for failed file/note ingestion and explain which document failed.
- **Access / membership boundary**: If a source is not visible in `knowledge.sources`, explain that the requester may not be an owner or reader of that source in Knowledge settings.
