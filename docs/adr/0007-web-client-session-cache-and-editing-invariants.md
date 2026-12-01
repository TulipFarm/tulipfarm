# Web client session authority, cache isolation, and editing invariants

## Session authority and cache isolation

When serving a workspace from disk cache, reads may proceed immediately while
mutations wait for live session and membership confirmation. Only membership
admitted by the active client session authorizes cached data; disk-restored
membership alone is never sufficient. Early reads overlapped with admission are
single-use, require a successful result, and are scoped to the exact session,
workspace, and admitted membership. Logout clears cached chats immediately
without waiting on a stuck local database so private data never outlives the
session. Standalone session checks and mounted hooks share in-flight requests
to avoid duplicate auth round-trips.

## Chat delivery, resync, compaction, and citations

The chat client distinguishes rejected, definitely unsent, offline, updating,
and uncertain sends because recovery depends on whether the server may have
persisted the command. Replayed state never renews the silent-period resync
budget—only new work does—and active replies confirmed by history keep a slower
backup poll instead of surfacing as unconfirmed. Compaction status is stored
durably alongside covered messages rather than replacing them. Opening a
knowledge citation always rechecks access so cached passage text is never shown
after revocation or source changes.

## Tables, workflows, and browser UX invariants

Table export is bounded to the current page and rereads rows from the server so
cached deleted or unreadable rows are never exported. Date fields represent
calendar days and format in UTC to prevent timezone day shifts. Applied table
filters stay canonical in RSQL, preserving unfinished filter conditions across
mode switches and refusing oversized link filters rather than truncating them.
A newer saved workflow revision never silently rebases a local draft.

Embedded plan documents stay constrained by frame policy and open links in a
new tab because a sandboxed frame cannot navigate itself out. Drag-and-drop
targets swallow the browser's default file-open navigation even when uploads
are unavailable, and nested folder targets stop propagation to the outer list.
Delayed link handoffs never append to text the user has already started typing.
Directory status reads start together and retain prior answers so one slow
provider does not cause piecemeal UI updates.
