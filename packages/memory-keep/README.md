# Memory Keep client

A small adapter over `@tulipfarm/keep-sdk` for [Keep](https://github.com/TulipFarm/keep), the
open-source memory and knowledge service. TulipFarm talks to Keep over its
HTTP API via the official TypeScript SDK.

`createKeepClient({ endpoint, token })` offers:

- `health()`: `GET /v1/health/ready`, without the token.
- `memoryContext({ scope, query, budgetTokens, includePersonal, includeKnowledge })`:
  a budgeted context bundle from `POST /v1/memory/context`.
- `read`, `list`, `history`, `write`, `undo`, `delete`, `restore` and `forget`:
  the matching `POST /v1/memory/*` routes, with `Authorization: Bearer <token>`.
  `write` takes `expectedRevisionId` for compare-and-swap and an
  `idempotencyKey` so a retried write is applied once. `delete` moves a file to
  the trash, where `restore` can bring it back for 7 days; `forget` erases a
  file, an entry or exact text from every revision and cannot be undone.
- `ingestKnowledge`, `searchKnowledge` and `forgetKnowledgeSource`: the
  `POST /v1/knowledge/ingest`, `/search` and `/forget_source` routes. Searches
  pass `sourceIds` (at most `keepKnowledgeAllowlistLimit`, 20,000, per call), and
  Keep matches only those sources; an empty list matches nothing. Keep before
  0.4.0 takes at most `keepKnowledgeEarlierAllowlistLimit`, 1000.
- `ingestKnowledgeBatch`: several documents in one `POST /v1/knowledge/ingest_batch`
  call, each with its own result, so one refused document doesn't stop the
  others. Keep before 0.4.0 has no such route, and the result is `not_found`.
- `addEntry`, `listEntries`, `updateEntry` and `removeEntries`: one typed memory
  in a file, without reading and rewriting the file. An add merges into an entry
  that says nearly the same and drops the oldest above `keepNewest`. Keep before
  0.4.0 has no such routes, and the result is `not_found`.
- `knowledgeExcerpts`: the passages that answer one question, with their dates, from
  `POST /v1/knowledge/context`. An empty list means Keep found nothing relevant.
  Keep before 0.4.0 has no such route, and the result is `not_found`.

Every call has a timeout (2 seconds by default) and refuses redirects. Memory
routes return a typed `KeepMemoryResult`: `ok`, `unavailable` (slow, missing,
not ready or refusing the token), `conflict` (with the current head when Keep
reports it), `not_found` or `rejected` (with Keep's error code). An unavailable
service is never an empty successful answer. Results and errors never include
the token, and the client never logs memory text.

`scope.ts` maps TulipFarm owners to Keep scopes. A member's personal memory is
`{ user: 'ws-<workspaceId>-m-<membershipId>' }` with no project, so a new
membership starts with an empty tree. Both ids must be UUIDs, and each is
written as 25 base-36 characters so the id fits Keep's 64-character limit.
A workspace's Knowledge corpus is `keepWorkspaceKnowledgeScope(workspaceId)`,
`{ user: 'ws-<workspaceId>-kb' }`. It holds every published Knowledge document
in the workspace, so each search names the documents its reader may see.
A chat's compacted messages are `keepConversationScope(workspaceId, conversationId)`,
`{ user: 'ws-<workspaceId>-c-<conversationId>' }`, which never equals a member
or Knowledge scope.

The conversations package uses the client whenever `KEEP_ENDPOINT` is set: for
personal memory (see `packages/conversations/src/keep-personal-memory.ts`) and
for chat recall, which sends messages that compaction moves out of a chat's
context to Keep and recalls the relevant ones for later replies (see
`packages/conversations/src/keep-chat-recall.ts`). The knowledge package sends
published Knowledge to Keep and searches it there; see `packages/knowledge/src/internal/keep.ts`.
