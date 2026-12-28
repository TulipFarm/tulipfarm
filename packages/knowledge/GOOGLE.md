# Google corpus domain

Inspected and implemented 4 October 2026. Runtime ownership is
`src/internal/google.ts`; public input and response schemas are in
`src/google-contracts.ts`. Provider observations come from
`@tulipfarm/google-workspace/corpus`.

## Composition

Create `google = createGoogleKnowledge({ runtime, provider })`. Pass the same
`google` to `createKnowledgeSearch` through its optional
`google` property. Other knowledge callers can spread `google.authority`
into `createKnowledge({ runtime, ...google.authority })`.

The service exports `discover(workspaceId, userId, kind, cursor?)`,
`configure(workspaceId, userId, { commandId, selection, memberIds })`,
`list(workspaceId, userId)`,
`manage(workspaceId, userId, sourceId, { commandId, action })`,
`due(workspaceId)`, `process({ workspaceId, sourceId, generation })`,
`refresh(workspaceId, userId, sourceId)`,
`evidence(workspaceId, userId, citation)`,
`original(workspaceId, userId, documentId, revisionId)`, and
`status(workspaceId, userId, documentId)`.

The configure command ID is the source ID. Member IDs are membership incarnation
IDs. The owner is always included. Gmail rejects any other member. Source lists
are owner management views; document status requires current document authority.
Management actions are pause, resume, retry, and remove. Retry can rebind a newer
integration generation for the same Google account. A different account requires
a new source selection.

After a pass fails with `not-linked` or `reconnect-required`, an active source is
not due again until its owner has reader access. If the next pass fails either way
again, it waits 10 minutes instead of 30 seconds.

When Google rate-limits two passes in a row and no page was saved between them,
the source waits at least 5 minutes. A rate-limited access check waits longer than
its source, so the next pass lists pages before it checks access again.

## Reconciliation and authority

This adapter uses full reconciliation rather than a changes feed. Each work item
processes one provider page, or at most 20 unseen entries during reconciliation.
A Gmail work item processes up to ten pages of 10 messages and saves its place
after each page, so a rate limit keeps the pages already finished.
Drive folder selections retain a breadth-first folder queue and the current
provider page token in SQL. Shared drives and Gmail retain provider page tokens.
The page checkpoint commits only after all item outcomes have been persisted.
Replay reuses immutable revision and publication identities.

After a complete traversal, missing items receive exact provider checks. Only
authoritative not-found or outside-selection responses tombstone documents.
Missing listing entries alone never establish deletion. A rejected page cursor
starts a new reconciliation generation without deleting unseen entries.
Limits are 20,000 traversal pages per reconciliation, 10,000 queued or visited
folders, and 20,000 retained item identities per workspace. Reaching a limit
reports failure and preserves existing data. Native originals and parser outputs
share the existing knowledge retention quotas.

An item that fails with an unexpected error is recorded as failed and logged, and
the pass continues. Storage, account and rate-limit errors still stop the pass.

Explicit reader refresh checks at most 20 exact documents with that reader's own
integration and a durable cursor. Each owner work item also performs bounded proof
renewal. Neither has to keep every proof live, because an expired proof is checked
again [when a document is used](#checking-access-when-a-document-is-used).

## Checking access when a document is used

This applies to Google, Slack, GitHub and Atlassian sources. Search also matches
documents whose proof has expired. Before a search result, a passage, a download, a
reply or a saved answer uses one, the reader's own integration checks that document
with the provider. A document with no earlier proof, or whose access was denied, isn't
checked again this way; `refresh` and sync do that.

- Access confirmed: the proof is renewed and the document is used.
- Access gone: the document is left out, and answers that used it are hidden.
- Provider unavailable: search returns partial coverage with `accessUnchecked`, and
  the agent is told the search was incomplete. Passages and downloads return 503, not 404. A saved answer says its sources couldn't be checked and shows again once a
  check succeeds. The error is logged as `knowledge.<provider>.access`.

Provider calls never run inside a transaction. Readers waiting on the same member and
document share one check. A failed check isn't repeated for 20 seconds, or for as long
as a rate limit asks. `src/internal/access-renewal.ts` holds the limits. The Rust
history route uses the same code through `POST /v1/internal/knowledge-access`, which
only accepts the internal adapter key.

Proof expiry is derived from the provider observation time, never from a local
cache read. SQL rechecks selected membership, live reader and manager account
identity, generation, status and scopes. Observed denial deletes the relevant
proof immediately. Search returns partial coverage for unavailable selected
sources and bounds `validUntil` by the actual returned proof expiries.

## Reader-first rollout

Deploy readers accepting common version 70 before applying
`common/0094_knowledge_google.sql`. Historical migration files are unchanged.
Google writes require version 70. Local ingestion preserves its older minimum
version; search retains its version 69 minimum and references no
Google relations before version 70. Migration composition verifies the unique
0094 prefix and preservation of old receipts.

## Automatic Knowledge

A newly granted Drive or Gmail read scope also
creates owner-only sources automatically; see [automatic integration Knowledge](../../docs/knowledge-defaults-delivery.md). Drive uses the
`drive-all` selection (every file the account can open, current version). Gmail uses
the whole mailbox over a rolling 90-day window, excluding Spam and Trash.
Reauthorization and existing integrations are not backfilled.

## Verification

`test/google.integration.ts` runs through restricted PostgreSQL logins and the
actual parser and search coordinator with an in-memory Keep.
Google responses are fixtures. Live Google authorization,
real mailbox/Drive behavior, and production throughput remain unverified.
